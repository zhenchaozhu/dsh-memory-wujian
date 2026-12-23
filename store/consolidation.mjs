// Memory consolidation records in the store: one consolidation_runs row per run, and the archive,
// one row per item a run took out. An archived item keeps its memories row with status archived, so
// nothing reads it any more (every reader takes active items only); restoring it makes it active
// again and pinned (a user's decision), and drops its archive row: the item it was merged into stays.
// An item still archived `ARCHIVE_RETENTION_DAYS` after its archive time is deleted by the next run
// (consolidation/purge.mjs); the run records how many as `purged`, apart from the archive counts.
import { database, transaction } from './db.mjs'
import { problem } from './compat.mjs'
import { USAGE_FIELDS } from './usage.mjs'
import { v2Item } from './memory.mjs'
import { changeItemRow, itemRow, itemRows } from './items.mjs'

export const REASONS = Object.freeze(['exact', 'expired', 'similarity', 'llm', 'unused', 'overflow'])
/** Days an archived item is kept from its archive time; config.consolidation.archiveRetentionDays overrides it. */
export const ARCHIVE_RETENTION_DAYS = 30
const DAY = 864e5
const USAGE_SET = USAGE_FIELDS.map(field => `${field.column} = ?`).join(', ')

/**
 * Record a run as running; returns its id. `watermark` is the latest item update at the start and
 * `checked` the active items then.
 */
export function startRun(home, { trigger, at }) {
  const db = database(home)
  return transaction(db, () => {
    const rows = itemRows(db)
    const watermark = rows.reduce((latest, row) => latest === null || row.updated_at > latest ? row.updated_at : latest, null)
    const checked = rows.filter(row => row.status === 'active').length
    return Number(db.prepare("INSERT INTO consolidation_runs (trigger, status, started_at, watermark, checked) VALUES (?, 'running', ?, ?, ?)")
      .run(trigger, at.toISOString(), watermark, checked).lastInsertRowid)
  })
}

/** @param {{ status: string, at: Date, counts: Record<string, number>, usage: Record<string, number>, error?: string | null }} end */
export function finishRun(home, id, { status, at, counts, usage, error = null }) {
  database(home).prepare(`UPDATE consolidation_runs SET status = ?, ended_at = ?, exact = ?, expired = ?, similarity = ?, llm = ?, unused = ?, overflow = ?, purged = ?, filed = ?, rebuild = ?,
    ${USAGE_SET}, error = ? WHERE id = ?`).run(status, at.toISOString(), ...REASONS.map(reason => counts[reason] ?? 0), counts.purged ?? 0, counts.filed ?? 0,
    counts.rebuild ? JSON.stringify(counts.rebuild) : null,
    ...USAGE_FIELDS.map(field => usage[field.key] ?? 0), error, id)
}

/** A run left running by a Host that did not stop cleanly is recorded as failed. */
export function failUnfinished(home, at) {
  database(home).prepare("UPDATE consolidation_runs SET status = 'failed', ended_at = ?, error = ? WHERE status = 'running'")
    .run(at.toISOString(), '整理没有正常结束（Host 已退出）')
}

const boundary = row => row ? { id: row.id, startedAt: row.started_at, watermark: row.watermark } : null
/** When the latest run started by `trigger` started (an ISO time), or undefined before any. */
export const lastStarted = (home, trigger) => database(home)
  .prepare('SELECT started_at FROM consolidation_runs WHERE trigger = ? ORDER BY id DESC LIMIT 1').get(trigger)?.started_at
/** The latest run of any outcome: the new-item threshold counts from its watermark. */
export const lastRun = home => boundary(database(home).prepare('SELECT * FROM consolidation_runs ORDER BY id DESC LIMIT 1').get())

/**
 * Note that the model has judged `rows` (memories rows as sent), merged or not; the caller holds the
 * step's transaction. A row that changed meanwhile (its version moved) stays new. The time is the
 * clock items' updated_at is written with, so a later change is newer.
 */
export function markConsolidated(db, rows) {
  const at = new Date().toISOString()
  for (const row of rows) changeItemRow(db, row.id, { consolidated_at: at }, { when: { version: row.version } })
}

/** Items written since the latest run started (all of them before any run), besides those a run wrote. */
export function newItemsSince(home) {
  const watermark = lastRun(home)?.watermark ?? ''
  return itemRows(database(home)).filter(row => row.origin !== 'consolidated' && row.created_at > watermark).length
}

const runView = row => ({
  id: row.id, trigger: row.trigger, status: row.status, startedAt: row.started_at, endedAt: row.ended_at, checked: row.checked,
  archived: Object.fromEntries(REASONS.map(reason => [reason, row[reason]])), purged: row.purged, filed: row.filed, rebuild: row.rebuild ? JSON.parse(row.rebuild) : null,
  usage: Object.fromEntries(USAGE_FIELDS.map(field => [field.key, row[field.column]])), error: row.error,
})

/** Runs newest first, at most `limit`. */
export const listRuns = (home, limit = 50) => database(home).prepare('SELECT * FROM consolidation_runs ORDER BY id DESC LIMIT ?').all(limit).map(runView)

/**
 * Archive `rows` (memories rows) for one reason; the caller holds the step's transaction. The
 * version moves, so an edit made from a page that still shows the item conflicts.
 */
export function archiveRows(db, rows, { reason, targetId = null, batchId, at }) {
  const insert = db.prepare('INSERT INTO archive (memory_id, reason, target_id, batch_id, archived_at, snapshot) VALUES (?, ?, ?, ?, ?, ?)')
  for (const row of rows) {
    insert.run(row.id, reason, targetId, batchId, at.toISOString(), JSON.stringify(v2Item(row)))
    changeItemRow(db, row.id, { status: 'archived' }, { bump: true, when: { status: 'active' } })
  }
  return rows.length
}

/**
 * Archived items, latest first: `{ id, reason, targetId, batchId, archivedAt, deleteAt, item }` (item: the item as archived;
 * deleteAt: when the retention ends, after which the next run deletes it).
 */
export function listArchived(home, { retentionDays = ARCHIVE_RETENTION_DAYS } = {}) {
  const db = database(home), archived = new Set(itemRows(db).filter(row => row.status === 'archived').map(row => row.id))
  const records = db.prepare('SELECT * FROM archive ORDER BY id DESC').all().filter(row => archived.has(row.memory_id))
  return records.map(row => ({ id: row.memory_id, reason: row.reason, targetId: row.target_id, batchId: row.batch_id,
    archivedAt: row.archived_at, deleteAt: new Date(Date.parse(row.archived_at) + retentionDays * DAY).toISOString(), item: JSON.parse(row.snapshot) }))
}

/**
 * Restore archived item `id`: active, pinned, its version moved on, back in its scope's inbox; the
 * restore counts as a use, so the 30 days until it is unused again start now (ADR-0008). 404 when
 * it is not archived.
 */
export function restoreArchived(home, id) {
  const db = database(home)
  return transaction(db, () => {
    if (itemRow(db, id)?.status !== 'archived') throw problem('没有这条已归档的记忆。', 404)
    const now = new Date().toISOString()
    changeItemRow(db, id, { status: 'active', pinned: 1, updated_at: now, last_used_at: now }, { bump: true })
    db.prepare('DELETE FROM archive WHERE memory_id = ?').run(id)
    db.prepare('UPDATE settings SET revision = revision + 1, updated_at = ? WHERE id = 1').run(now)
    return v2Item(itemRow(db, id))
  })
}
