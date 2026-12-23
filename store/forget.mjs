// Forgetting a permanently deleted session (the carrier's session deletion: PD-W04, PD-W06, PD-W07).
// Synchronous: the carrier calls it with no Host running, after the session's Host stopped or at
// startup before one starts, so the plugin's internal API is not there to ask.
import { transaction, withStore } from './db.mjs'
import { sourceKey } from './credential-keys.mjs'
import { policyKey } from './legacy.mjs'
import { touch } from './memory.mjs'
import { deleteItemRows, itemRows } from './items.mjs'

/**
 * Deletes session `sessionId`'s memory switch and its extraction cursor;
 * with `sourceMemories`, also every item whose source is the session, in any status (a consolidated
 * item carries the source of the earliest item it merged, consolidation/apply.mjs), and the pending
 * items that would replace one of them. The extraction log and auxiliary usage rows stay: they are
 * the account's cost records (request counts and tokens) and hold no memory text.
 * Idempotent: nothing left to delete returns zeros. Throws a 503 problem, writing nothing, while the
 * first-version import fails. The first-version policy file is not touched: once the import commits
 * it is never read again (store/policy.mjs reads it only without a store; legacy.mjs imports once).
 * @returns {{ policies: number, memories: number }} rows deleted
 */
export function forgetSession(home, sessionId, { sourceMemories = false } = {}) {
  if (typeof sessionId !== 'string' || !sessionId) throw new TypeError('缺少会话标识')
  const key = policyKey(sessionId)
  return withStore(home, db => transaction(db, () => {
    const policies = Number(db.prepare('DELETE FROM session_policies WHERE key = ?').run(key).changes)
    db.prepare('DELETE FROM extraction_cursors WHERE session_id = ?').run(sessionId)
    let memories = 0
    if (sourceMemories) {
      const source = sourceKey(db, sessionId)
      const rows = itemRows(db), sourced = new Set(rows.filter(row => row.source === source).map(row => row.id))
      memories += deleteItemRows(db, rows.filter(row => sourced.has(row.pending_of) && row.source !== source).map(row => row.id))
      memories += deleteItemRows(db, [...sourced])
      if (memories) touch(db, new Date().toISOString())
    }
    return { policies, memories }
  }))
}
