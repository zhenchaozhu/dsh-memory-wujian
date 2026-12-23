// The first-version memory document ({enabled, mode, blocked, items}) mapped onto the
// store, for the first-version import (legacy.mjs). The category mapping also serves the
// import of first-version export files (transfer.mjs).
import { randomUUID } from 'node:crypto'

export const problem = (message, status = 400, extra) => Object.assign(new Error(message), { status }, extra)
export const CATEGORIES = ['沟通偏好', '工作背景', '项目与决策', '经验约定']
export const TYPE_OF = { 工作背景: 'user', 沟通偏好: 'feedback', 项目与决策: 'project', 经验约定: 'feedback' }
export const CATEGORY_OF = { user: '工作背景', feedback: '沟通偏好', project: '项目与决策', reference: '经验约定' }
const ORIGINS = ['manual', 'conversation', 'auto', 'import']
export const today = () => new Date().toLocaleDateString('sv-SE')
/** The first version's ceiling on a memory document's items; only the first-version import (legacy.mjs) checks it. */
export const ITEM_LIMIT = 500

/** First-version items rarely stored an origin; the page derived it from the source label. */
export function originOf(item) {
  if (ORIGINS.includes(item.origin)) return item.origin
  const source = item.source || ''
  if (/自动|示例/.test(source)) return 'auto'
  if (/要求|对话/.test(source)) return 'conversation'
  if (/导入/.test(source)) return 'import'
  return 'manual'
}

/** Validate one document: at most 500 items of at most 5000 characters; unknown fields dropped. */
export function normalizeMemory(value) {
  if (!value || typeof value !== 'object') throw problem('记忆数据格式不正确。')
  const items = Array.isArray(value.items) ? value.items : []
  if (items.length > ITEM_LIMIT) throw problem(`记忆最多 ${ITEM_LIMIT} 条。`)
  const ids = new Set()
  return {
    enabled: value.enabled !== false,
    mode: value.mode === 'explicit' ? 'explicit' : 'auto',
    blocked: Array.isArray(value.blocked) ? value.blocked.filter(t => typeof t === 'string' && t.trim()).map(t => t.trim()) : [],
    items: items.map((item, index) => {
      if (!item || typeof item.text !== 'string' || !item.text.trim() || item.text.trim().length > 5000) throw problem(`第 ${index + 1} 条记忆内容无效。`)
      const id = typeof item.id === 'string' && item.id ? item.id : randomUUID()
      if (ids.has(id)) throw problem(`第 ${index + 1} 条记忆的 id 与前面的条目重复。`)
      ids.add(id)
      return {
        id, text: item.text.trim(),
        category: CATEGORIES.includes(item.category) ? item.category : '经验约定',
        project: typeof item.project === 'string' ? item.project.slice(0, 100) : '',
        ...(typeof item.workspace === 'string' && item.workspace ? { workspace: item.workspace } : {}),
        source: typeof item.source === 'string' ? item.source : '手动添加',
        sourceId: typeof item.sourceId === 'string' ? item.sourceId : '',
        updated: typeof item.updated === 'string' && item.updated ? item.updated : today(),
        enabled: item.enabled !== false,
        origin: originOf(item),
        ...(item.editedByUser === true ? { editedByUser: true } : {}),
      }
    }),
  }
}

/** Store one normalized document item; imported and page-written items are permanent. */
export function insertCompatItem(db, item, position, now) {
  db.prepare(`INSERT INTO memories (id, content, type, durability, workspace, origin, source, status, pinned, version,
    legacy_label, created_at, updated_at, position, category, source_label, updated_day, edited_by_user)
    VALUES (?, ?, ?, 'permanent', ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
    item.id, item.text, TYPE_OF[item.category], item.workspace ?? null, item.origin, item.sourceId || null,
    item.enabled ? 'active' : 'disabled', item.origin === 'manual' || item.editedByUser ? 1 : 0, item.project || null,
    now, now, position, item.category, item.source, item.updated, item.editedByUser ? 1 : 0)
}
