// The settings page's preview of the next consolidation run (整理预览): the steps without the model worked out on
// the current items with the same judgments a run archives by (dedupe.mjs, expire.mjs, evict.mjs), reading
// only. Similarity merging and filing depend on the model's answers, so they are named and not worked out: the
// preview sends no request and records no usage.
import { database } from '../store/db.mjs'
import { v2Item } from '../store/memory.mjs'
import { itemRows } from '../store/items.mjs'
import { STEPS } from './prompt.mjs'
import { exactDuplicates } from './dedupe.mjs'
import { expiredRows } from './expire.mjs'
import { evictionRows } from './evict.mjs'

const MODEL_NOTE = '需调用模型，执行时确定'
export const MODEL_STEPS = Object.freeze([{ reason: 'similarity', label: STEPS.similar.label, note: MODEL_NOTE },
  { reason: 'filed', label: '归入领域', note: MODEL_NOTE }])

/**
 * @returns {{ checked: number, items: object[], counts: { exact: number, expired: number, unused: number, overflow: number }, modelSteps: object[] }}
 *   `checked` the active items a run would start from; `items` what those steps would archive, in
 *   step order, as `{ id, reason, targetId, item, target }` (`target` the item kept, null for an expired or evicted one).
 */
export function previewRun(home, at) {
  const db = database(home)
  const checked = itemRows(db).filter(row => row.status === 'active').length
  const items = []
  for (const { kept, rows } of exactDuplicates(db)) {
    const target = v2Item(kept)
    for (const row of rows) items.push({ id: row.id, reason: 'exact', targetId: kept.id, item: v2Item(row), target })
  }
  // Step 1 commits before step 2 looks: what it takes out is not expired as well.
  const skip = new Set(items.map(entry => entry.id))
  for (const row of expiredRows(db, at, { skip })) items.push({ id: row.id, reason: 'expired', targetId: null, item: v2Item(row), target: null })
  const counts = { exact: skip.size, expired: items.length - skip.size }
  // Then the cap and the 30 days (evict.mjs), on what steps 1 and 2 leave.
  const { unused, overflow } = evictionRows(db, at, { skip: new Set(items.map(entry => entry.id)) })
  for (const [reason, rows] of [['unused', unused], ['overflow', overflow]]) {
    for (const row of rows) items.push({ id: row.id, reason, targetId: null, item: v2Item(row), target: null })
  }
  Object.assign(counts, { unused: unused.length, overflow: overflow.length })
  return { checked, items, counts, modelSteps: MODEL_STEPS }
}
