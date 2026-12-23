// Memory consolidation on the internal API, for the settings page (ticket 11):
//   POST /product/memory/consolidation               start a run by hand → 202 { id }; 409 while one runs
//   GET  /product/memory/consolidation/preview       the next run's steps 1 and 2 worked out without writing
//                                                    (consolidation/preview.mjs); 409 while a run is going
//   GET  /product/memory/consolidation/runs          { runs }, newest first
//   GET  /product/memory/archived                    { items }, latest archived first, each with its deleteAt
//   POST /product/memory/archived/:id/restore        { item }; 404 when the item is not archived
import { problem } from '../store/compat.mjs'
import { listArchived, listRuns, restoreArchived } from '../store/consolidation.mjs'
import { database } from '../store/db.mjs'

import { itemPathId } from './item-path-id.mjs'
const only = (method, allowed) => { if (method !== allowed) throw problem(`仅支持 ${allowed}。`, 405) }

/**
 * `archiveRetentionDays`: config.consolidation's override of the retention the archived list's deleteAt counts from.
 * @returns {Promise<{ status?: number, data: object } | undefined>} undefined when the path is not one of these
 */
export async function consolidationRequest(home, rest, method, { consolidation, archiveRetentionDays } = {}) {
  const [head] = rest
  if (head === 'consolidation' && rest.length === 1) {
    only(method, 'POST')
    database(home)
    if (!consolidation) throw problem('记忆整理未启动。', 503)
    return { status: 202, data: consolidation.start('manual') }
  }
  if (head === 'consolidation' && rest.length === 2 && rest[1] === 'preview') {
    only(method, 'GET')
    database(home)
    if (!consolidation) throw problem('记忆整理未启动。', 503)
    return { data: consolidation.preview() }
  }
  if (head === 'consolidation' && rest.length === 2 && rest[1] === 'runs') { only(method, 'GET'); return { data: { runs: listRuns(home) } } }
  if (head === 'archived' && rest.length === 1) { only(method, 'GET'); return { data: { items: listArchived(home, { retentionDays: archiveRetentionDays }) } } }
  if (head === 'archived' && rest.length === 3 && rest[2] === 'restore') {
    const id = itemPathId(rest[1])
    if (!id) throw problem('没有这条已归档的记忆。', 404)
    only(method, 'POST')
    return { data: { item: restoreArchived(home, id) } }
  }
  return undefined
}
