// Pending items (待确认): what automatic extraction wrote instead of changing a pinned item. Each
// names that item in pending_of and stays outside every prompt and search until the user chooses:
// keep the original (the pending item is dropped) or replace the original's content with it.
import { database, transaction } from './db.mjs'
import { problem, today } from './compat.mjs'
import { categoryFor, touch, v2Item } from './memory.mjs'
import { changeItemRow, deleteItemRows, itemRow, itemRows } from './items.mjs'

const CHOICES = ['keep', 'replace']

/** `[{ pending, original }]`, newest pending first. Cleanup detaches a surviving candidate with a null original. */
export function listPending(home) {
  const db = database(home), rows = itemRows(db), byId = new Map(rows.map(row => [row.id, row]))
  return rows.filter(row => row.status === 'pending').sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : a.position - b.position))
    .map(row => ({ pending: v2Item(row), row: row.pending_of && byId.get(row.pending_of) }))
    .filter(entry => entry.row !== undefined).map(entry => ({ pending: entry.pending, original: entry.row ? v2Item(entry.row) : null }))
}

/**
 * Resolve pending item `id` with `choice` against `version`, the original's version as the page
 * showed it. Only the original's version is compared: a pending item cannot change while pending
 * (updateItem refuses it with 409, and forgetting the original deletes it), so what the page showed
 * of it is what is stored until it is resolved. One transaction: the original is
 * rewritten (replace) and the pending item deleted, or neither. 404 when either is gone, 409 when
 * the original changed. Returns the original after.
 */
export function resolvePending(home, id, input) {
  if (!input || typeof input !== 'object') throw problem('请求体必须是对象。')
  if (!CHOICES.includes(input.choice)) throw problem('choice 必须是 keep 或 replace。')
  if (!Number.isInteger(input.version)) throw problem('缺少 version，无法确认要处理的版本。')
  const db = database(home)
  return transaction(db, () => {
    const found = itemRow(db, id), pending = found?.status === 'pending' ? found : undefined
    if (!pending) throw problem('这条待确认的记忆已处理或不存在。', 404)
    const original = pending.pending_of && itemRow(db, pending.pending_of)
    if (!original && pending.pending_of !== null) throw problem('原记忆已不存在。', 404)
    const version = original?.version ?? pending.version
    if (version !== input.version) {
      throw problem(`原记忆已被修改（当前版本 ${version}），请刷新后重试。`, 409, { version })
    }
    const now = new Date().toISOString()
    if (!original) {
      touch(db, now)
      if (input.choice === 'keep') {
        deleteItemRows(db, [id])
        return null
      }
      changeItemRow(db, id, { status: 'active', pinned: 1, updated_at: now }, { bump: true })
      return v2Item(itemRow(db, id))
    }
    if (input.choice === 'replace') {
      const legacyType = pending.legacy_type ?? null
      changeItemRow(db, original.id, { content: pending.content, type: legacyType ?? original.type, legacy_type: legacyType, durability: pending.durability, expires_at: pending.expires_at,
        scope: pending.scope, workspace: pending.workspace, is_core: pending.is_core,
        updated_at: now, category: categoryFor(legacyType, original), updated_day: today() }, { bump: true })
    }
    deleteItemRows(db, [id])
    touch(db, now)
    return v2Item(itemRow(db, original.id))
  })
}
