// Step 2, expired temporary items (过期归档): an active, non-pinned temporary item whose
// expiresAt is at or before the plugin's "now" is archived as `expired`, with nowhere it went.
// A temporary item without an expiry is not archived here: like any item, it goes once unused for
// 30 days (consolidation/evict.mjs).
// The judgment reads only: the run archives what it finds, the preview (consolidation/preview.mjs) lists it.
import { archiveRows } from '../store/consolidation.mjs'
import { byCreated, itemRows } from '../store/items.mjs'

/**
 * What step 2 would archive at `at`: memories rows. `skip` holds ids an earlier step of the same
 * (previewed) run takes out first; a run's own earlier steps have already made theirs inactive.
 */
export function expiredRows(db, at, { skip = new Set() } = {}) {
  const now = at.toISOString()
  return itemRows(db).filter(row => row.status === 'active' && !row.pinned && row.durability === 'temporary' && row.expires_at !== null
    && row.expires_at <= now && !skip.has(row.id)).sort(byCreated)
}

/** The caller holds the step's transaction; returns the number archived. */
export function expire(db, { batchId, at }) {
  return archiveRows(db, expiredRows(db, at), { reason: 'expired', batchId, at })
}
