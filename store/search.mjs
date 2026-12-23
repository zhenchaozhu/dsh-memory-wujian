// The one memory search: the memory tool, extraction's related items
// and the settings page all call searchMemories, so they rank and filter the same way.
// Items are scored in memory with BM25 (ADR-0007: no stored full-text index), over the same tokens
// and with the same constants SQLite FTS5's bm25() used, so results rank as they did.
import { database } from './db.mjs'
import { problem } from './compat.mjs'
import { queryTerms, tokens } from './memory-index.mjs'
import { v2Item } from './memory.mjs'
import { workspaceKey } from './credential-keys.mjs'
import { itemRows } from './items.mjs'

const DAY = 864e5
const K1 = 1.2, B = 0.75

// Recent use and use count each add at most 10%, so they only reorder close hits.
function usageWeight(row, now) {
  const used = Math.min(1, Math.log1p(row.use_count) / Math.log(20))
  const recent = row.last_used_at ? Math.exp(-Math.max(0, now - Date.parse(row.last_used_at)) / (30 * DAY)) : 0
  return 1 + 0.1 * used + 0.1 * recent
}

/** How often the token sequence `phrase` occurs in `list`. */
function occurrences(list, phrase) {
  let count = 0
  for (let i = 0; i + phrase.length <= list.length; i++) if (phrase.every((token, j) => list[i + j] === token)) count++
  return count
}

/**
 * Items whose content shares a word with `query` (cut by the runtime's segmenter, any word
 * matches), not expired, of `statuses` (default active): account-level items plus those bound to
 * `workspace` (null or omitted: account-level only), or every workspace with `allWorkspaces`.
 * `terms` replaces the query's own terms (the memory tool passes a capped list).
 * Best first, at most `limit`, in the v2 item shape. BM25 ranks, its score weighted by use
 * (usageWeight). Document frequency and average length count every item, whatever its status,
 * as the full-text index did. Every search cuts every item afresh: nothing of an item's content
 * outlives the call (a forgotten item leaves no copy behind), and at the 256-item cap (ADR-0008)
 * this stays well inside the benchmark (fts-removed.test.mjs).
 * @param {string} home account home
 * @param {{ query?: string, terms?: string[], workspace?: string | null, limit?: number, statuses?: string[], allWorkspaces?: boolean, now?: number }} options
 */
export function searchMemories(home, { query, terms = queryTerms(query), workspace = null, limit = 8, statuses = ['active'], allWorkspaces = false, now = Date.now() } = {}) {
  if (!Number.isInteger(limit) || limit < 1) throw problem('limit 必须是正整数。')
  const phrases = terms.map(tokens).filter(phrase => phrase.length)
  if (!phrases.length) return []
  const db = database(home)
  // Term frequencies of every item, once: document frequency and length need all of them.
  const rows = itemRows(db)
  const counts = new Map(rows.map(row => {
    const list = tokens(row.content)
    return [row.id, { length: list.length, tf: phrases.map(phrase => occurrences(list, phrase)) }]
  }))
  const total = counts.size, average = [...counts.values()].reduce((sum, entry) => sum + entry.length, 0) / Math.max(1, total)
  const idf = phrases.map((_, i) => {
    const having = [...counts.values()].filter(entry => entry.tf[i] > 0).length
    const value = Math.log((total - having + 0.5) / (having + 0.5))
    return value > 0 ? value : 1e-6
  })
  const key = workspaceKey(db, workspace) || null, at = new Date(now).toISOString()
  const visible = row => statuses.includes(row.status) && (allWorkspaces || row.workspace === null || row.workspace === key)
    && (row.expires_at === null || row.expires_at > at)
  const scored = []
  for (const row of rows.filter(visible)) {
    const { length, tf } = counts.get(row.id), norm = K1 * (1 - B + B * length / average)
    const score = tf.reduce((sum, n, i) => n ? sum + idf[i] * n * (K1 + 1) / (n + norm) : sum, 0)
    if (score > 0) scored.push({ row, value: score * usageWeight(row, now) })
  }
  return scored.sort((a, b) => b.value - a.value || a.row.position - b.row.position || (a.row.id < b.row.id ? -1 : 1))
    .slice(0, limit).map(({ row }) => v2Item(row))
}
