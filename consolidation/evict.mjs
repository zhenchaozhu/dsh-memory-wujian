// The consolidation step that bounds the active items (ADR-0008), right after the retention clean-up
// and like it without the model and whatever the window: an active item not read for UNUSED_DAYS
// (since it was created when it never was) is archived as `unused`; of the rest, those past CAP by
// use count, then last use, are archived as `overflow`. Only the core preferences the system prompt
// actually carries are exempt, and they are not counted toward CAP. Archived items stay restorable.
import { archiveRows } from '../store/consolidation.mjs'
import { coreItemIds } from '../store/injection.mjs'
import { itemRows } from '../store/items.mjs'

export const CAP = 256
export const UNUSED_DAYS = 30
const DAY = 864e5

const lastUse = row => Date.parse(row.last_used_at ?? row.created_at)

const nonCoreActive = db => {
  const core = new Set(coreItemIds(db))
  return itemRows(db).filter(row => row.status === 'active' && !core.has(row.id))
}
const countsTowardCap = (row, at) => row.expires_at === null || Date.parse(row.expires_at) > at.getTime()

/** What the step would archive at `at`: `{ unused, overflow }`, memories rows; `skip` holds ids earlier steps take out. */
export function evictionRows(db, at, { skip = new Set() } = {}) {
  const cutoff = at.getTime() - UNUSED_DAYS * DAY
  const candidates = nonCoreActive(db).filter(row => !skip.has(row.id))
  const unused = candidates.filter(row => lastUse(row) < cutoff)
  const kept = candidates.filter(row => lastUse(row) >= cutoff && countsTowardCap(row, at))
    .sort((a, b) => b.use_count - a.use_count || lastUse(b) - lastUse(a) || (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : a.id < b.id ? -1 : 1))
  return { unused, overflow: kept.slice(CAP) }
}

/** Whether more active items than CAP count toward it now (the core preferences do not). */
export const overCap = (db, at = new Date()) => nonCoreActive(db).filter(row => countsTowardCap(row, at)).length > CAP

/** The caller holds the step's transaction; returns `{ unused, overflow }`, the numbers archived. */
export function evict(db, { batchId, at }) {
  const { unused, overflow } = evictionRows(db, at)
  return { unused: archiveRows(db, unused, { reason: 'unused', batchId, at }), overflow: archiveRows(db, overflow, { reason: 'overflow', batchId, at }) }
}
