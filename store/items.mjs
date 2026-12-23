// The one place that reads and writes item rows (ticket 03). Every other module goes through these
// functions and filters or orders the rows it gets back.
// The store's upgrade (store/db.mjs, store/compat.mjs, store/credential-upgrade.mjs,
// store/content-migration.mjs) still works on the table directly: it runs inside the upgrade.
// The contract callers rely on: rows keep the table's column names (snake_case, as below), and
// `row_order` is the insertion order, for ties in created_at. Deleting a row also removes its
// archive rows (a trigger on the table).
// Callers read every row and filter in JS: at the item counts involved (at most a few thousand
// short rows) a scan costs a few milliseconds, also on the per-request prompt assembly.
// Every function takes the caller's `db` and runs inside the caller's transaction, if any.
// ADR-0007, ticket 05: an active item's content is in its scope's domain file (store/domain-files.mjs),
// the table keeps '' in its place; a disabled, pending or archived item's content stays in the
// table. A transaction stages the content it writes, and just before it commits rewrites the files
// of the scopes it touched once, journaled (store/domain-files.mjs): a file that cannot be written
// fails the write and rolls it back, after a rollback the files are put back exactly as they were,
// and a crash between the files and the commit is resolved on the next start.
import { randomUUID } from 'node:crypto'
import { beforeCommitHooks, commitHooks, homeOf, rollbackHooks, transaction } from './db.mjs'
import { filedEntries, removeJournal, renderScopes, restoreFiles, touchedPaths, writeJournal } from './domain-files.mjs'
import { readDomains } from './domains.mjs'
import { problem } from './compat.mjs'

const COLUMNS = ['id', 'content', 'type', 'legacy_type', 'durability', 'expires_at', 'workspace', 'scope', 'is_core', 'origin', 'source', 'status', 'pinned', 'version',
  'legacy_label', 'use_count', 'last_used_at', 'created_at', 'updated_at', 'position', 'category', 'source_label', 'updated_day',
  'edited_by_user', 'pending_of', 'consolidated_at', 'domain', 'topic']
const ROWS = 'SELECT rowid AS row_order, * FROM memories'

// Per connection, while its transaction runs: the scopes (workspace values, null: account-level) it
// wrote to, the content of the active items it wrote, and what the files it rewrote held before.
// Each grows in place during the transaction and is dropped at its end.
const touched = new WeakMap(), staged = new WeakMap(), before = new WeakMap()
const drop = db => { touched.delete(db); staged.delete(db); before.delete(db) }
beforeCommitHooks.add(db => {
  const scopes = touched.get(db), home = homeOf(db)
  if (!scopes?.size) return
  const rows = itemRows(db), domains = readDomains(db), token = randomUUID()
  // The journal first, then the token in the table (it commits with the rows), then the files.
  const previous = writeJournal(home, token, touchedPaths(home, rows, scopes, domains))
  before.set(db, previous)
  db.prepare("INSERT INTO meta (key, value) VALUES ('files_journal', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(token)
  renderScopes(home, rows, scopes, previous, domains)
})
commitHooks.add(db => { if (before.has(db)) removeJournal(homeOf(db)); drop(db) })
rollbackHooks.add(db => {
  const previous = before.get(db), home = homeOf(db)
  drop(db)
  if (previous) transaction(db, () => { restoreFiles(previous); removeJournal(home) })
})

const noteScope = (db, scope) => { const all = touched.get(db) ?? new Set(); all.add(scope); touched.set(db, all) }
/** Have the open transaction rewrite the files of `scopes` (for a change to domain names or keywords alone). */
export const noteScopes = (db, scopes) => { for (const scope of scopes) noteScope(db, scope) }
const stageContent = (db, id, content) => { const all = staged.get(db) ?? new Map(); all.set(id, content); staged.set(db, all) }

/** Run `write` in the caller's transaction (or one of its own); `after` notes what it wrote. */
function written(db, write, after) {
  const run = () => { const result = write(); after(result); return result }
  return db.isTransaction ? run() : transaction(db, run)
}

/**
 * `rows` with the content of their active items: staged in this transaction, else from the files.
 * An active item with its content nowhere is an inconsistent store: refused (503) rather than read
 * as empty, so no write can store '' over it.
 */
function withContent(db, rows) {
  const stage = staged.get(db), filed = filedEntries(homeOf(db))
  const missing = rows.find(row => row.status === 'active' && !stage?.has(row.id) && !filed.has(row.id) && !row.content)
  if (missing) throw problem(`记忆不可用：条目 ${missing.id} 的正文不在领域文件里，请从备份恢复。`, 503)
  return rows.map(row => {
    if (row.status !== 'active') return row
    if (stage?.has(row.id)) return { ...row, content: stage.get(row.id) }
    const entry = filed.get(row.id)
    return entry ? { ...row, content: entry.content } : row
  })
}

const checked = keys => {
  const unknown = keys.find(key => !COLUMNS.includes(key))
  if (unknown) throw new Error(`memories has no column ${unknown}`)
  return keys
}

// Table and files are read together under the store's write lock: another process on this home
// rewrites its files before its commit, so a read in between would pair old rows with new files.
const locked = (db, read) => db.isTransaction ? read() : transaction(db, read)

/** One row by id, with its content, or undefined. */
export const itemRow = (db, id) => locked(db, () => { const row = db.prepare(`${ROWS} WHERE id = ?`).get(id); return row && withContent(db, [row])[0] })

/** Every row with its content, whatever its status, in page order (position, then insertion). */
export const itemRows = db => locked(db, () => withContent(db, db.prepare(`${ROWS} ORDER BY position, rowid`).all()))

/** Oldest first, insertion order breaking a tie (one import writes its items at one instant). */
export const byCreated = (a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : a.row_order - b.row_order)

/** The smallest position in use (0 when there is no item): a new item placed first goes below it. */
export const firstPosition = db => db.prepare('SELECT MIN(position) AS first FROM memories').get().first ?? 0

/** Insert one row; `row` holds column values by column name, the table's defaults fill the rest. */
export function insertItemRow(db, row) {
  const normalized = { ...row, type: row.type ?? 'reference',
    scope: row.scope ?? (row.workspace ? 'workspace' : 'account'),
    is_core: row.is_core ?? 0,
    ...(Object.hasOwn(row, 'legacy_type') ? {} : { legacy_type: row.type ?? null }) }
  const active = (normalized.status ?? 'active') === 'active', stored = active ? { ...normalized, content: '' } : normalized
  const keys = checked(Object.keys(stored))
  written(db, () => db.prepare(`INSERT INTO memories (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`).run(...keys.map(key => stored[key])),
    () => { noteScope(db, normalized.workspace ?? null); if (active) stageContent(db, normalized.id, normalized.content) })
}

/**
 * Set `changes` (column values by name) on row `id`; `bump` also moves its version on. `when` holds
 * column values the row must still have (e.g. `{ version: 3 }`, `{ status: 'active' }`), else it is
 * left as it is. Returns the number of rows changed (0 or 1). Content follows the status: it goes
 * to the files while the item is active, and back into the table when it stops being active.
 */
export function changeItemRow(db, id, changes, { bump = false, when = {} } = {}) {
  if (!Object.keys(changes).length && !bump) throw new Error('changeItemRow needs a column to change')
  checked(Object.keys(changes))
  const conditions = checked(Object.keys(when))
  // Read and write under the same lock: `current` is the row as the update finds it.
  let current, status, content
  return written(db, () => {
    current = itemRow(db, id)
    if (!current) return 0
    status = changes.status ?? current.status
    content = 'content' in changes ? changes.content : current.content
    // The table keeps the content only while the item is not active. An item that stops being
    // active or moves to another scope leaves its domain: it comes back through the inbox.
    const next = { ...changes }
    if ('workspace' in next) next.scope = next.workspace ? 'workspace' : 'account'
    if ('scope' in next && next.scope === 'account') next.workspace = null
    if ('workspace' in next && next.workspace) next.scope = 'workspace'
    const moved = status !== 'active' || ('workspace' in next && next.workspace !== current.workspace)
    const row = { ...next, content: status === 'active' ? '' : content, ...(moved ? { domain: null, topic: null } : {}) }, keys = Object.keys(row)
    const set = [...keys.map(key => `${key} = ?`), ...(bump ? ['version = version + 1'] : [])]
    return Number(db.prepare(`UPDATE memories SET ${set.join(', ')} WHERE id = ?${conditions.map(key => ` AND ${key} IS ?`).join('')}`)
      .run(...keys.map(key => row[key]), id, ...conditions.map(key => when[key])).changes)
  }, count => {
    if (!count) return
    noteScope(db, current.workspace)
    if ('workspace' in changes) noteScope(db, changes.workspace)
    if (status === 'active') stageContent(db, id, content); else staged.get(db)?.delete(id)
  })
}

/** Delete rows by id (the store's triggers remove their archive rows); returns the number deleted. */
export function deleteItemRows(db, ids) {
  if (!ids.length) return 0
  const wanted = new Set(ids), scopes = db.prepare(ROWS).all().filter(row => wanted.has(row.id)).map(row => row.workspace)
  const remove = db.prepare('DELETE FROM memories WHERE id = ?')
  return written(db, () => ids.reduce((count, id) => count + Number(remove.run(id).changes), 0),
    () => { for (const scope of scopes) noteScope(db, scope); for (const id of ids) staged.get(db)?.delete(id) })
}

/** Count one use of each item at `at`; its version and update time stay, so no edit conflicts with it. */
export function recordUses(db, ids, at) {
  const use = db.prepare('UPDATE memories SET use_count = use_count + 1, last_used_at = ? WHERE id = ?')
  for (const id of ids) use.run(at, id)
}
