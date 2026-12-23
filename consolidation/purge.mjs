// The step after step 2, archive retention (保留期): an item still archived whose archive time is
// more than `retentionDays` before the plugin's "now" is deleted for good. Deleting its memories row
// deletes, by the store's triggers, its archive row (store/db.mjs); a restored item is active and left alone.
import { touch } from '../store/memory.mjs'
import { deleteItemRows, itemRows } from '../store/items.mjs'

const DAY = 864e5

/** The caller holds the step's transaction; returns the number deleted. */
export function purge(db, { at, retentionDays }) {
  const cutoff = new Date(at.getTime() - retentionDays * DAY).toISOString()
  const due = new Set(db.prepare('SELECT memory_id FROM archive GROUP BY memory_id HAVING MAX(archived_at) < ?').all(cutoff).map(row => row.memory_id))
  const deleted = deleteItemRows(db, itemRows(db).filter(row => row.status === 'archived' && due.has(row.id)).map(row => row.id))
  if (deleted) touch(db, new Date().toISOString())
  return deleted
}
