// ADR-0007, ticket 05: active items' content moves from the table into the domain files, once; on
// every later open a half-done file rewrite is resolved and the table and the files are put back
// in line, the files winning.
import { CATEGORY_OF } from './compat.mjs'
import { upgradeCredentials, finishCredentialUpgrade } from './credential-upgrade.mjs'
import { domainOfPath, filedEntries, inboxPaths, readJournal, removeJournal, renderAll, restoreFiles, scopePaths, touchedPaths, writeJournal } from './domain-files.mjs'
import { readDomains } from './domains.mjs'
import { randomUUID } from 'node:crypto'
import { readdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const ROWS = 'SELECT rowid AS row_order, * FROM memories ORDER BY position, rowid'
const MARKER = 'content_in_files'
const LEGACY_TYPES = ['user', 'feedback', 'project', 'reference']

/** Whether the content is still to move (the store is copied first, store/db.mjs). */
const contentToMove = db => !db.prepare('SELECT 1 FROM meta WHERE key = ?').get(MARKER)

function sanitizeSnapshot(partial) {
  const copy = new DatabaseSync(partial)
  try {
    copy.exec('PRAGMA journal_mode = MEMORY; PRAGMA secure_delete = ON')
    upgradeCredentials(copy)
    finishCredentialUpgrade(copy)
  } finally { copy.close() }
}

export function backupOnce(db, home, previous) {
  if (!contentToMove(db) && db.prepare("SELECT 1 FROM meta WHERE key='domain_files_since'").get()) return
  if (previous !== undefined) {
    if (!/^\d+$/.test(previous)) throw new Error('Invalid memory schema version')
    const dir = join(home, 'memory'), name = `memory.db.bak-${previous}`, partial = join(dir, `${name}.partial`)
    const snapshot = new DatabaseSync(join(dir, 'memory.db'), { readOnly: true })
    try {
      rmSync(partial, { force: true })
      snapshot.prepare('VACUUM INTO ?').run(partial)
      if (db.prepare("SELECT 1 FROM meta WHERE key='credential_cleanup_pending'").get()) sanitizeSnapshot(partial)
      renameSync(partial, join(dir, name))
    } finally {
      snapshot.close()
      rmSync(partial, { force: true })
    }
    for (const file of readdirSync(dir)) {
      if (file !== name && /^memory\.db\.bak-\d+(\.partial)?$/.test(file)) rmSync(join(dir, file), { force: true })
    }
  }
  db.prepare("INSERT OR IGNORE INTO meta VALUES ('domain_files_since', ?)").run(new Date().toISOString())
}

// A transaction's file rewrite whose journal is still there: it committed if its token did, and
// then the new files stay; else the old files go back.
export function settleJournal(db, home, warn) {
  const journal = readJournal(home)
  if (!journal) return
  const committed = db.prepare("SELECT value FROM meta WHERE key = 'files_journal'").get()?.value === journal.token
  if (!committed) { restoreFiles(journal.previous); warn('domain files of an unfinished write were put back as they were') }
  removeJournal(home)
}

/**
 * First open: every active item is written to its scope's file from the table, the files are read
 * back and compared item by item, and only then does the table drop its copy of that content (one
 * transaction: a file that cannot be written, or reads back different, leaves the table as it was
 * and throws; the files written so far match the table, so nothing is lost).
 * Later opens: an item filed but not active in the table is made active and takes the file's
 * metadata, a filed item missing from the table gets a row from the file, and an active item whose
 * file lacks it loses its row; each case is logged. An active item whose scope has no file at all is
 * not dropped: the store refuses to open (a missing or moved directory is not a deletion). Then the
 * files are rewritten from the result.
 * @param {(what: string) => void} warn
 */
export function settleContent(db, home, warn) {
  settleJournal(db, home, warn)
  if (contentToMove(db)) {
    const rows = db.prepare(ROWS).all()
    const domains = readDomains(db), token = randomUUID()
    const scopes = rows.filter(row => row.status === 'active').map(row => row.workspace)
    const paths = new Set([...inboxPaths(home), ...touchedPaths(home, rows, scopes, domains)])
    if (paths.size) {
      writeJournal(home, token, [...paths])
      db.prepare("INSERT OR REPLACE INTO meta VALUES ('files_journal', ?)").run(token)
    }
    renderAll(home, rows, domains)
    const filed = filedEntries(home)
    for (const row of rows.filter(row => row.status === 'active')) {
      if (filed.get(row.id)?.content !== row.content) throw new Error(`domain file check failed for item ${row.id}`)
    }
    db.prepare("UPDATE memories SET content = '' WHERE status = 'active'").run()
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(MARKER, new Date().toISOString())
    return
  }
  const filed = filedEntries(home), rows = db.prepare(ROWS).all(), byId = new Map(rows.map(row => [row.id, row]))
  for (const row of rows.filter(row => row.status === 'active' && !row.content && !filed.has(row.id))) {
    if (!scopePaths(home, row.workspace).length) throw new Error(`the domain files of active item ${row.id}'s scope are missing; restore them or the backup before opening`)
    warn(`active item ${row.id} is not in its domain file; its row is removed`)
    db.prepare('DELETE FROM memories WHERE id = ?').run(row.id)
  }
  let first = db.prepare('SELECT MIN(position) AS first FROM memories').get().first ?? 0
  for (const entry of filed.values()) {
    const row = byId.get(entry.id), meta = entry.meta, durability = meta.expires_at ? 'temporary' : 'permanent'
    const scope = meta.workspace ? 'workspace' : 'account'
    const legacyType = Object.hasOwn(meta, 'legacy_type') ? meta.legacy_type : row?.legacy_type ?? (entry.type === 'reference' ? null : entry.type)
    if (legacyType !== null && !LEGACY_TYPES.includes(legacyType)) throw new Error(`domain file entry ${entry.id} has invalid legacy_type`)
    if (meta.is_core !== undefined && typeof meta.is_core !== 'boolean') throw new Error(`domain file entry ${entry.id} has invalid is_core`)
    const isCore = meta.is_core ?? (['user', 'feedback'].includes(legacyType) && durability === 'permanent' && scope === 'account')
    if (isCore && (scope !== 'account' || durability !== 'permanent')) throw new Error(`domain file entry ${entry.id} has invalid core scope`)
    if (!row) {
      warn(`item ${entry.id} is in a domain file but not in the table; its row is restored from the file`)
      db.prepare(`INSERT INTO memories (id, content, type, legacy_type, durability, expires_at, workspace, scope, is_core, origin, source, status, pinned, version,
        created_at, updated_at, position, category, source_label, updated_day) VALUES (?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, ?, ?, ?, ?, ?, '从文件恢复', ?
      )`)
        .run(entry.id, entry.type, legacyType, durability, meta.expires_at, meta.workspace, scope, isCore ? 1 : 0, meta.origin, meta.source,
          entry.version, meta.created, meta.updated, --first, CATEGORY_OF[legacyType] ?? '经验约定', String(meta.updated).slice(0, 10))
    } else if (row.status !== 'active' || row.version !== entry.version || (row.legacy_type ?? row.type) !== entry.type
      || row.workspace !== meta.workspace || row.expires_at !== meta.expires_at || !!row.is_core !== !!isCore) {
      warn(`item ${entry.id} differs between its domain file and the table; the file's state is kept`)
      db.prepare(`UPDATE memories SET status = 'active', content = '', pending_of = NULL, version = ?, type = ?, legacy_type = ?, category = ?, workspace = ?, scope = ?,
        is_core = ?, expires_at = ?, durability = ? WHERE id = ?`).run(entry.version, entry.type, legacyType, (row.legacy_type ?? null) === legacyType ? row.category : CATEGORY_OF[legacyType] ?? row.category ?? '经验约定',
        meta.workspace, scope, isCore ? 1 : 0, meta.expires_at, durability, entry.id)
    }
    // The domain and topic it is filed under are the file's too.
    const domain = domainOfPath(entry.path), topic = domain ? entry.topic : null
    if (!row || row.domain !== domain || row.topic !== topic) db.prepare('UPDATE memories SET domain = ?, topic = ? WHERE id = ?').run(domain, topic, entry.id)
  }
  // A filed domain the table has no row for gets one from its file's front matter (a split part's
  // name loses its （i/n）).
  for (const path of inboxPaths(home)) {
    const slug = domainOfPath(path), entry = [...filed.values()].find(item => item.path === path)
    if (!slug || !entry) continue
    const scope = entry.meta.workspace ?? ''
    if (db.prepare('SELECT 1 FROM domains WHERE scope = ? AND slug = ?').get(scope, slug)) continue
    const head = Object.fromEntries([...readFileSync(path, 'utf8').matchAll(/^(domain|keywords): (.*)$/gm)].slice(0, 2).map(match => [match[1], match[2]]))
    warn(`domain ${slug} is in a domain file but not in the table; it is restored from the file`)
    db.prepare('INSERT INTO domains (scope, slug, name, keywords) VALUES (?, ?, ?, ?)').run(scope, slug, (head.domain ?? slug).replace(/（\d+\/\d+）$/, ''), head.keywords ?? '')
  }
  // The files again from the reconciled table, with each active item's content from the files.
  const merged = db.prepare(ROWS).all().map(row => row.status === 'active' && filed.has(row.id) ? { ...row, content: filed.get(row.id).content } : row)
  renderAll(home, merged, readDomains(db))
}
