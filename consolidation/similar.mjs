// Step 3's candidates (相似合并): active, non-pinned items in the same scope (the same workspace,
// or both account-level) whose similarity reaches the threshold form pairs;
// pairs joined through a shared item make one group, and each group goes out as one request.
//
// The similarity is a parameter: by default the Jaccard index of the two items' query-term sets
// (store/memory-index.mjs queryTerms, the words a memory search matches on).
import { queryTerms } from '../store/memory-index.mjs'

export const SIMILARITY_DEFAULT = 0.5

/** @returns {(a: object, b: object) => number} the Jaccard index of two memories rows' query terms, in [0, 1] */
export function termOverlap() {
  const terms = new Map()
  const of = row => { if (!terms.has(row.id)) terms.set(row.id, new Set(queryTerms(row.content))); return terms.get(row.id) }
  return (a, b) => {
    const left = of(a), right = of(b)
    let shared = 0
    for (const term of left) if (right.has(term)) shared++
    const union = left.size + right.size - shared
    return union ? shared / union : 0
  }
}

/**
 * @param {object[]} rows active, non-pinned memories rows, earliest first
 * @param {{ fresh: (row) => boolean, threshold?: number, similarity?: (a, b) => number }} options
 *   a pair counts only when one of its items is fresh (new or changed since the last finished run)
 * @returns {object[][]} groups of at least two rows, in the order of their earliest item
 */
export function similarGroups(rows, { fresh, threshold = SIMILARITY_DEFAULT, similarity = termOverlap() }) {
  const parent = new Map(rows.map(row => [row.id, row.id]))
  const root = id => { while (parent.get(id) !== id) { parent.set(id, parent.get(parent.get(id))); id = parent.get(id) } return id }
  const buckets = new Map()
  for (const row of rows) {
    const key = JSON.stringify([row.scope ?? (row.workspace ? 'workspace' : 'account'), row.workspace, !!row.is_core])
    if (!buckets.has(key)) buckets.set(key, [])
    buckets.get(key).push(row)
  }
  for (const bucket of buckets.values()) {
    for (let i = 0; i < bucket.length; i++) {
      for (let j = i + 1; j < bucket.length; j++) {
        const a = bucket[i], b = bucket[j]
        if ((fresh(a) || fresh(b)) && similarity(a, b) >= threshold) parent.set(root(a.id), root(b.id))
      }
    }
  }
  const groups = new Map()
  for (const row of rows) {
    const key = root(row.id)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row)
  }
  return [...groups.values()].filter(group => group.length > 1)
}
