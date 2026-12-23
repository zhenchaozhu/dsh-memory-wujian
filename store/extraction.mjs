// Automatic extraction progress in the store: one cursor per session (the next event seq not yet
// extracted, the failed attempts on the segment starting there, and the day it was last postponed
// over the daily limit, if it still is) and the session's log of auxiliary requests. The usage of
// each request that reported one is an aux_usage row (store/usage.mjs) the log row points to.
import { matchesBlocked } from './credential-keys.mjs'
import { database, openStore, transaction } from './db.mjs'
import { USAGE_COLUMNS, recordUsage, withUsage } from './usage.mjs'

/** Whether the account extracts at all: long-term memory on and the mode "自动记住". */
export function autoExtraction(home) {
  const settings = openStore(home).db?.prepare('SELECT enabled, mode FROM settings WHERE id = 1').get()
  return !!settings?.enabled && settings.mode === 'auto'
}

/** `{ nextSeq, attempts }`; a session never extracted starts at seq 0. */
export function readCursor(home, sessionId) {
  const row = database(home).prepare('SELECT next_seq, attempts FROM extraction_cursors WHERE session_id = ?').get(sessionId)
  return { nextSeq: row?.next_seq ?? 0, attempts: row?.attempts ?? 0 }
}

// Any move of the cursor ends a postponement: the content it held back has been dealt with.
function writeCursor(db, sessionId, nextSeq, attempts) {
  db.prepare(`INSERT INTO extraction_cursors (session_id, next_seq, attempts, updated_at) VALUES (?, ?, ?, ?)
    ON CONFLICT (session_id) DO UPDATE SET next_seq = excluded.next_seq, attempts = excluded.attempts, updated_at = excluded.updated_at,
    postponed_day = NULL, postponed_route = NULL`)
    .run(sessionId, nextSeq, attempts, new Date().toISOString())
}

const insertLog = (db, entry) => db.prepare(`INSERT INTO extraction_log (session_id, at, from_seq, to_seq, status, attempt, provider, model,
  input_bytes, operations, error, usage_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(entry.sessionId, new Date().toISOString(), entry.fromSeq,
  entry.toSeq, entry.status, entry.attempt, entry.route?.provider ?? null, entry.route?.model ?? null, entry.inputBytes ?? null,
  entry.operations ?? null, entry.error ?? null, entry.usageId ?? null)

/**
 * Record one finished request on segment [fromSeq, toSeq) and move the cursor: past the segment
 * when it succeeded or failed for the `maxAttempts`-th time (then logged as skipped), else kept
 * with one more failed attempt. A request the provider reported usage for (`entry.usage`, a DSH
 * TokenUsage: an answer, valid output or not, or a billed failure) is recorded as auxiliary usage at `entry.at`.
 * Cursor, log and usage change together.
 * @returns {'done' | 'failed' | 'skipped'}
 */
export function settleSegment(home, entry, maxAttempts) {
  const db = database(home)
  return transaction(db, () => {
    const attempt = readCursor(home, entry.sessionId).attempts + 1
    const status = entry.ok ? 'done' : attempt >= maxAttempts ? 'skipped' : 'failed'
    const usageId = entry.usage ? recordUsage(home, { kind: 'extraction', sessionId: entry.sessionId, usage: entry.usage }, entry.at) : undefined
    insertLog(db, { ...entry, status, attempt, usageId })
    if (status === 'failed') writeCursor(db, entry.sessionId, entry.fromSeq, attempt)
    else writeCursor(db, entry.sessionId, entry.toSeq, 0)
    return status
  })
}

/**
 * Record an extraction of segment [fromSeq, toSeq) that was not sent because the auxiliary usage of
 * account day `day` was over the daily limit (status over_limit). The cursor and its attempts stay;
 * the session is marked postponed on `day` with its route (`entry.route`), for postponedSessions.
 */
export function logOverLimit(home, entry, day) {
  const db = database(home)
  transaction(db, () => {
    insertLog(db, { ...entry, status: 'over_limit', attempt: 0, error: 'daily_limit' })
    const route = entry.route ? JSON.stringify({ provider: entry.route.provider, model: entry.route.model }) : null
    db.prepare(`INSERT INTO extraction_cursors (session_id, next_seq, attempts, updated_at, postponed_day, postponed_route) VALUES (?, 0, 0, ?, ?, ?)
      ON CONFLICT (session_id) DO UPDATE SET postponed_day = excluded.postponed_day, postponed_route = excluded.postponed_route`)
      .run(entry.sessionId, new Date().toISOString(), day, route)
  })
}

/** Sessions postponed on an account day before `today`, oldest first, with the route each had: `[{ sessionId, route }]`. */
export const postponedSessions = (home, today) => database(home).prepare(`SELECT session_id, postponed_route FROM extraction_cursors
  WHERE postponed_day IS NOT NULL AND postponed_day < ? ORDER BY postponed_day, updated_at`).all(today)
  .map(row => ({ sessionId: row.session_id, route: row.postponed_route ? JSON.parse(row.postponed_route) : undefined }))

/** End a postponement without extracting, e.g. for a session no longer stored. */
export const dropPostponed = (home, sessionId) => database(home)
  .prepare('UPDATE extraction_cursors SET postponed_day = NULL, postponed_route = NULL WHERE session_id = ?').run(sessionId)

/** Move the cursor without a request, e.g. past events before a re-enable. */
export const advanceCursor = (home, sessionId, nextSeq) => writeCursor(database(home), sessionId, nextSeq, 0)

/** The session's auxiliary requests, oldest first; `usage` is the four parts, null when none was recorded. */
export const extractionLog = (home, sessionId) => database(home).prepare(`SELECT l.at, l.from_seq AS fromSeq, l.to_seq AS toSeq, l.status,
  l.attempt, l.provider, l.model, l.input_bytes AS inputBytes, l.operations, l.error, ${USAGE_COLUMNS} FROM extraction_log l LEFT JOIN aux_usage u ON u.id = l.usage_id
  WHERE l.session_id = ? ORDER BY l.id`).all(sessionId).map(withUsage)

/** Whether `content` (trimmed) is on the "不要记住" list; createItem refuses those on its own. */
export const isBlocked = (home, content) => matchesBlocked(database(home), content)
