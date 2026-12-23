// Export and import of long-term memory items. An import takes this plugin's export or the
// file the first-version page exported ({ items } with text/category/project/enabled), and
// applies the write entry's checks: "不要记住" content and items already stored are skipped.
import { matchesBlocked, containsCredential, sourceKey } from './credential-keys.mjs'
import { redactCredentialLiterals } from './credentials.mjs'
import { randomUUID } from 'node:crypto'
import { database, transaction } from './db.mjs'
import { CATEGORIES, CATEGORY_OF, TYPE_OF, problem, today } from './compat.mjs'
import { firstPosition, insertItemRow, itemRows } from './items.mjs'

const TYPES = ['user', 'feedback', 'project', 'reference']
const ORIGINS = ['manual', 'conversation', 'auto', 'import', 'consolidated']
// Imported items keep the first-version ceiling, not the 500 characters of a new item.
const IMPORT_CONTENT_LIMIT = 5000
const kept = row => row.status === 'active' || row.status === 'disabled'
// One file's ceiling; the account itself has no ceiling on its item count.
const FILE_ITEMS = 500

export function exportItems(home) {
  const rows = itemRows(database(home)).filter(kept)
  return { version: 2, exportedAt: new Date().toISOString(), items: rows.map(row => ({
    content: row.content, ...(row.legacy_type ? { type: row.legacy_type } : {}), scope: row.scope ?? (row.workspace ? 'workspace' : 'account'),
    isCore: !!row.is_core, durability: row.durability, expiresAt: row.expires_at,
    workspace: row.workspace, status: row.status, origin: row.origin, source: row.source, legacyLabel: row.legacy_label })) }
}

// An invalid item is skipped with one of these fixed reasons; the reason never carries its content.
export const IMPORT_REASONS = {
  workspace: '工作区不能含凭据', shape: '条目格式不正确', content: `内容为空或超过 ${IMPORT_CONTENT_LIMIT} 字`,
  type: '类型无效', expiry: '临时记忆缺少有效的到期时间', origin: '来源无效',
}
const invalid = reason => Object.assign(new Error(IMPORT_REASONS[reason]), { importReason: reason })
const text = value => {
  const content = typeof value === 'string' ? redactCredentialLiterals(value) : ''
  if (!content || content.length > IMPORT_CONTENT_LIMIT) throw invalid('content')
  return content
}
const workspaceOf = value => {
  if (typeof value !== 'string' || !value) return null
  if (containsCredential(value)) throw invalid('workspace')
  return value
}

function firstVersionEntry(item) {
  const category = CATEGORIES.includes(item.category) ? item.category : '经验约定'
  const workspace = workspaceOf(item.workspace), type = TYPE_OF[category]
  return { content: text(item.text), type, isCore: ['user', 'feedback'].includes(type) && !workspace, scope: workspace ? 'workspace' : 'account', category, durability: 'permanent', expiresAt: null,
    workspace, status: item.enabled === false ? 'disabled' : 'active',
    origin: 'import', source: typeof item.sourceId === 'string' && item.sourceId ? item.sourceId : null,
    legacyLabel: typeof item.project === 'string' && item.project ? redactCredentialLiterals(item.project).slice(0, 100) : null }
}

function entry(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) throw invalid('shape')
  if (typeof item.content !== 'string') return firstVersionEntry(item)
  if (item.type !== undefined && !TYPES.includes(item.type)) throw invalid('type')
  if (item.durability !== undefined && !['permanent', 'temporary'].includes(item.durability)) throw invalid('shape')
  const durability = item.durability ?? 'permanent'
  const expires = durability === 'temporary' ? Date.parse(item.expiresAt) : NaN
  if (durability === 'temporary' && !Number.isFinite(expires)) throw invalid('expiry')
  const workspace = workspaceOf(item.workspace), scope = item.scope ?? (workspace ? 'workspace' : 'account')
  if (!['account', 'workspace'].includes(scope) || (scope === 'workspace' && !workspace) || (scope === 'account' && workspace)) throw invalid('shape')
  if (item.isCore !== undefined && typeof item.isCore !== 'boolean') throw invalid('shape')
  if (item.status !== undefined && !['active', 'disabled'].includes(item.status)) throw invalid('shape')
  if (item.origin !== undefined && !ORIGINS.includes(item.origin)) throw invalid('origin')
  if (item.source !== undefined && item.source !== null && typeof item.source !== 'string') throw invalid('shape')
  const isCore = item.isCore === undefined ? (['user', 'feedback'].includes(item.type) && durability === 'permanent' && scope === 'account') : item.isCore
  if (isCore && (scope !== 'account' || durability !== 'permanent')) throw invalid('shape')
  return { content: text(item.content), type: item.type ?? null, category: CATEGORY_OF[item.type] ?? '经验约定', durability,
    isCore, scope, expiresAt: durability === 'temporary' ? new Date(expires).toISOString() : null, workspace,
    status: item.status ?? 'active', origin: item.origin ?? 'import', source: item.source || null,
    legacyLabel: typeof item.legacyLabel === 'string' && item.legacyLabel ? redactCredentialLiterals(item.legacyLabel) || null : null }
}

/**
 * Valid items are imported and invalid ones skipped; `errors` names each skipped invalid item by
 * its index in the file. A file without an item list, or with more than 500 items, is refused.
 * @returns {{ imported: number, skipped: number, errors: { index: number, reason: string }[] }}
 */
export function importItems(home, value) {
  const list = Array.isArray(value) ? value : value?.items
  if (!Array.isArray(list) || !list.length) throw problem('请选择有效的记忆导出文件：需要包含记忆条目。')
  if (list.length > FILE_ITEMS) throw problem(`一次最多导入 ${FILE_ITEMS} 条记忆。`)
  const entries = [], errors = []
  list.forEach((item, index) => {
    try { entries.push(entry(item)) } catch (error) {
      if (!error.importReason) throw error
      errors.push({ index, reason: error.message })
    }
  })
  const db = database(home)
  return transaction(db, () => {
    const stored = new Set(itemRows(db).filter(kept).map(row => JSON.stringify([row.content, row.workspace])))
    const fresh = entries.filter(item => {
      const key = JSON.stringify([item.content, item.workspace])
      if (matchesBlocked(db, item.content) || stored.has(key)) return false
      stored.add(key)
      return true
    })
    const now = new Date().toISOString(), first = firstPosition(db)
    // The file's order is kept above the existing items, as the first-version page placed them.
    fresh.forEach((item, index) => insertItemRow(db, { id: randomUUID(), content: item.content, legacy_type: item.type, is_core: item.isCore ? 1 : 0,
      scope: item.scope, durability: item.durability, expires_at: item.expiresAt, workspace: item.workspace, origin: item.origin, source: sourceKey(db, item.source), status: item.status, pinned: 0, version: 1,
      legacy_label: item.legacyLabel, created_at: now, updated_at: now, position: first - fresh.length + index, category: item.category,
      source_label: '用户导入', updated_day: today() }))
    return { imported: fresh.length, skipped: list.length - fresh.length, errors }
  })
}
