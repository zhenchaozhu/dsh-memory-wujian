// Step 1, exact duplicates (精确去重, Q-36): active items whose text is the same after
// normalisation (NFKC, whitespace and punctuation removed, lower case) in the same scope (the
// same workspace, or both account-level). The earliest created stays, or the pinned one when the
// group has one; every pinned item stays. The rest are archived as `exact` pointing at the one kept.
// The judgment reads only: the run archives what it finds, the preview (consolidation/preview.mjs) lists it.
import { archiveRows } from '../store/consolidation.mjs'
import { byCreated, itemRows } from '../store/items.mjs'

export const normalized = text => String(text).normalize('NFKC').replace(/[\s\p{P}]/gu, '').toLowerCase()

/** What step 1 would archive now: `[{ kept, rows }]`, `rows` the memories rows to archive pointing at `kept`. */
export function exactDuplicates(db) {
  const groups = new Map()
  // rowid breaks a tie in created_at (one import writes its items at one instant) in insert order.
  for (const row of itemRows(db).filter(row => row.status === 'active').sort(byCreated)) {
    const text = normalized(row.content)
    if (!text) continue
    const key = JSON.stringify([row.workspace, text])
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row)
  }
  const found = []
  for (const group of groups.values()) {
    if (group.length < 2) continue
    const kept = group.find(row => row.pinned) ?? group[0]
    const rows = group.filter(row => row !== kept && !row.pinned)
    if (rows.length) found.push({ kept, rows })
  }
  return found
}

/** The caller holds the step's transaction; returns the number archived. */
export function dedupe(db, { batchId, at }) {
  let archived = 0
  for (const { kept, rows } of exactDuplicates(db)) archived += archiveRows(db, rows, { reason: 'exact', targetId: kept.id, batchId, at })
  return archived
}
