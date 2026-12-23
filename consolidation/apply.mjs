// What a checked answer (consolidation/prompt.mjs parseAnswer) changes, inside the step's
// transaction. Each merge writes one new item (origin consolidated, not pinned, in the candidates'
// scope) and archives its sources pointing at it; each expired id is archived with nowhere it went.
// A merge or expiry whose items changed while the request was out (edited, pinned, archived,
// forgotten: any version move) is left out, so a user's change is never overwritten.
import { matchesBlocked } from '../store/credential-keys.mjs'
import { randomUUID } from 'node:crypto'
import { archiveRows } from '../store/consolidation.mjs'
import { CATEGORY_OF, today } from '../store/compat.mjs'
import { insertItemRow, itemRow } from '../store/items.mjs'

/**
 * @param {object} db the store, in the caller's transaction
 * @param {{ merges: object[], expire: string[] }} answer
 * @param {{ rows: object[], reason: 'similarity' | 'llm', batchId: number, at: Date }} context `rows`: the candidates as sent
 * @returns {{ merged: number, expired: number }} items archived as `reason` and as expired
 */
export function applyAnswer(db, answer, { rows, reason, batchId, at }) {
  const sent = new Map(rows.map(row => [row.id, row]))
  const read = id => { const row = itemRow(db, id); return row?.status === 'active' && !row.pinned ? row : undefined }
  // The rows as they are now, or null when any of them is no longer as it was sent.
  const unchanged = ids => {
    const now = ids.map(read)
    return now.every((row, index) => row && row.version === sent.get(ids[index]).version) ? now : null
  }
  const result = { merged: 0, expired: 0 }
  for (const merge of answer.merges) {
    const sources = unchanged(merge.from)
    if (!sources || matchesBlocked(db, merge.content)) continue
    const id = randomUUID(), now = new Date().toISOString()
    const earliest = [...sources].sort((a, b) => (a.created_at < b.created_at ? -1 : a.created_at > b.created_at ? 1 : 0))[0]
    const scope = earliest.scope ?? (earliest.workspace ? 'workspace' : 'account')
    insertItemRow(db, { id, content: merge.content,
      legacy_type: merge.type ?? earliest.legacy_type ?? null,
      is_core: sources.every(row => row.is_core) && scope === 'account' && merge.durability === 'permanent' ? 1 : 0,
      durability: merge.durability, expires_at: merge.expiresAt, scope,
      workspace: earliest.workspace, origin: 'consolidated', source: earliest.source, status: 'active', pinned: 0, version: 1,
      created_at: now, updated_at: now, position: Math.min(...sources.map(row => row.position)), category: CATEGORY_OF[merge.type ?? earliest.legacy_type] ?? earliest.category ?? '经验约定',
      source_label: '记忆整理', updated_day: today() })
    result.merged += archiveRows(db, sources, { reason, targetId: id, batchId, at })
  }
  const expired = unchanged(answer.expire)
  if (expired) result.expired += archiveRows(db, expired, { reason: 'expired', batchId, at })
  if (result.merged || result.expired) db.prepare('UPDATE settings SET revision = revision + 1, updated_at = ? WHERE id = 1').run(new Date().toISOString())
  return result
}
