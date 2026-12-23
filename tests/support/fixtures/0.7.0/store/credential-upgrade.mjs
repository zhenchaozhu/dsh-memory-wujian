import { validTime, validTimeZone } from './legacy-time.mjs'
import { randomBytes } from 'node:crypto'
import { redactCredentialLiterals } from './credentials.mjs'
import { blockedTag, memoryId, sourceKey, workspaceKey } from './credential-keys.mjs'
import { indexMemories } from './memory-index.mjs'

// Runs before any first-version import. The importer writes only cleaned fields.
export function upgradeCredentials(db) {
  const settings = db.prepare('SELECT updated_at FROM settings WHERE id=1').get()
  if (settings?.updated_at != null && !validTime(settings.updated_at)) {
    db.exec("UPDATE settings SET updated_at=NULL WHERE id=1; INSERT OR REPLACE INTO meta VALUES ('credential_cleanup_pending','1')")
  }
  // An old SQLite's session_policies.time_zone (added as a later column; store/db.mjs's
  // addColumns runs first) may hold a value no version ever validated on write. storedPolicy
  // already filters it out of every read (store/legacy.mjs's policyShape), so it never reaches
  // extraction's prompt — but the illegal value, which could be anything pasted into the field,
  // must not keep sitting in storage on every start. Runs every start, not only the first.
  const badZone = db.prepare('SELECT key, time_zone FROM session_policies').all()
    .filter(row => row.time_zone != null && !validTimeZone(row.time_zone))
  if (badZone.length) {
    const clear = db.prepare('UPDATE session_policies SET time_zone=NULL WHERE key=?')
    for (const { key } of badZone) clear.run(key)
    db.exec("INSERT OR REPLACE INTO meta VALUES ('credential_cleanup_pending','1')")
  }
  if (db.prepare("SELECT 1 FROM meta WHERE key = 'blocked_hmac_key'").get()) return
  db.prepare("INSERT INTO meta VALUES ('blocked_hmac_key', ?)").run(randomBytes(32).toString('hex'))
  for (const { position, text } of db.prepare('SELECT * FROM blocked').all()) {
    db.prepare('UPDATE blocked SET text = ? WHERE position = ?').run(blockedTag(db, text), position)
  }
  for (const { key, workspace } of db.prepare('SELECT key,workspace FROM session_policies').all()) {
    const mapped = workspaceKey(db, workspace)
    if (mapped !== workspace) db.prepare('UPDATE session_policies SET workspace=? WHERE key=?').run(mapped, key)
  }
  for (const row of db.prepare('SELECT id,content FROM memories').all()) {
    if (!redactCredentialLiterals(row.content)) {
      db.prepare('UPDATE memories SET pending_of=NULL, version=version+1 WHERE pending_of=?').run(row.id)
      db.prepare('DELETE FROM memories WHERE id=?').run(row.id)
    }
  }
  for (const row of db.prepare('SELECT * FROM memories').all()) {
    const content = redactCredentialLiterals(row.content)
    const original = [row.id, row.workspace, row.pending_of, row.legacy_label, row.source_label, row.source, row.updated_day]
    // source is an identifier (forgetSession and consolidation match it exactly), not display
    // text: it gets the same stable key every other identifier does, never a text redaction
    // that could blank it and sever the item's association with its source.
    const clean = [memoryId(db, row.id), workspaceKey(db, row.workspace), memoryId(db, row.pending_of),
      row.legacy_label === null ? null : redactCredentialLiterals(row.legacy_label),
      row.source_label === null ? null : redactCredentialLiterals(row.source_label),
      row.source === null ? null : sourceKey(db, row.source),
      row.updated_day === null ? null : redactCredentialLiterals(row.updated_day)]
    if (content !== row.content || clean.some((text, i) => text !== original[i])) {
      db.prepare(`UPDATE memories SET content=?,id=?,workspace=?,pending_of=?,legacy_label=?,source_label=?,source=?,updated_day=?,
        version=version+1 WHERE id=?`).run(content, ...clean, row.id)
    }
  }
  for (const { id, snapshot, memory_id, target_id } of db.prepare('SELECT * FROM archive').all()) {
    const item = JSON.parse(snapshot)
    if (item.workspace) item.workspace = workspaceKey(db, item.workspace)
    for (const key of ['id', 'pendingOf']) if (item[key]) item[key] = memoryId(db, item[key])
    if (typeof item.source === 'string') item.source = sourceKey(db, item.source)
    for (const key of ['content', 'legacyLabel']) if (typeof item[key] === 'string') item[key] = redactCredentialLiterals(item[key])
    db.prepare('UPDATE archive SET snapshot=?,memory_id=?,target_id=? WHERE id=?').run(JSON.stringify(item), memoryId(db, memory_id), memoryId(db, target_id), id)
  }
  indexMemories(db)
  db.exec("INSERT INTO memory_search(memory_search) VALUES ('optimize'); INSERT OR REPLACE INTO meta VALUES ('credential_cleanup_pending','1')")
}

export function finishCredentialUpgrade(db) {
  if (!db.prepare("SELECT 1 FROM meta WHERE key='credential_cleanup_pending'").get()) return
  db.exec('VACUUM')
  if (db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy) throw new Error('记忆清洗等待数据库读者退出')
  db.exec("DELETE FROM meta WHERE key='credential_cleanup_pending'")
}
