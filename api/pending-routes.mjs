// Pending items (待确认) on the internal API, for the settings page (ticket 11):
//   GET  /product/memory/pending                 { items: [{ pending, original }] }, newest first
//   POST /product/memory/pending/:id/resolve     { choice: 'keep' | 'replace', version } → { item }
//        A candidate detached by credential cleanup has original=null and uses its own version.
import { problem } from '../store/compat.mjs'
import { listPending, resolvePending } from '../store/pending.mjs'

import { itemPathId } from './item-path-id.mjs'
const only = (method, allowed) => { if (method !== allowed) throw problem(`仅支持 ${allowed}。`, 405) }

/** @param {string[]} rest path segments after /product/memory, starting with 'pending' */
export async function pendingRequest(home, rest, request, body) {
  if (rest.length === 1) { only(request.method, 'GET'); return { data: { items: listPending(home) } } }
  if (rest.length !== 3 || rest[2] !== 'resolve') throw problem('接口不存在。', 404)
  const id = itemPathId(rest[1])
  if (!id) throw problem('这条待确认的记忆已处理或不存在。', 404)
  only(request.method, 'POST')
  return { data: { item: resolvePending(home, id, await body(request)) } }
}
