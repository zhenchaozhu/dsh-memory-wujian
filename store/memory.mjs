// Long-term memory items in the store: one-item writes that compare each item's own version.
// What a prompt brings in is store/injection.mjs.
import { blockedTag, matchesBlocked, containsCredential, sourceKey } from './credential-keys.mjs'
import { redactCredentialLiterals } from './credentials.mjs'
import { randomUUID } from 'node:crypto'
import { database, transaction } from './db.mjs'
import { CATEGORY_OF, problem, today } from './compat.mjs'
import { changeItemRow, deleteItemRows, firstPosition, insertItemRow, itemRow, itemRows } from './items.mjs'

const TYPES = ['user', 'feedback', 'project', 'reference']
const STATUSES = ['active', 'disabled']
const CONTENT_LIMIT = 500
// No write is refused for the number of items: consolidation archives past the cap (ADR-0008,
// consolidation/evict.mjs). Not the first version's ITEM_LIMIT (store/compat.mjs), which bounds its import only.

export const v2Item = row => ({
  id: row.id, content: row.content, ...(row.legacy_type ? { type: row.legacy_type } : {}), scope: row.scope ?? (row.workspace ? 'workspace' : 'account'),
  isCore: !!row.is_core, durability: row.durability, expiresAt: row.expires_at, workspace: row.workspace,
  origin: row.origin, source: row.source, status: row.status, pinned: !!row.pinned, version: row.version, legacyLabel: row.legacy_label,
  useCount: row.use_count, lastUsedAt: row.last_used_at, createdAt: row.created_at, updatedAt: row.updated_at,
  pendingOf: row.pending_of ?? null,
})

// The settings row's revision still moves with every item write; nothing compares it any more.
export const touch = (db, now) => db.prepare('UPDATE settings SET revision = revision + 1, updated_at = ? WHERE id = 1').run(now)
/** The first-version category for `row` written with `type`: kept while the type stays, else the type's own. */
export const categoryFor = (type, row) => type && type === (row.legacy_type ?? row.type) ? row.category : CATEGORY_OF[type] ?? row.category ?? '经验约定'

export const listItems = home => itemRows(database(home)).map(v2Item)

function fields(input, base = {}) {
  if (!input || typeof input !== 'object') throw problem('请求体必须是对象。')
  const value = { ...base, ...Object.fromEntries(['content', 'type', 'durability', 'expiresAt', 'workspace', 'scope', 'isCore', 'status'].filter(key => key in input).map(key => [key, input[key]])) }
  const content = typeof value.content === 'string' ? redactCredentialLiterals(value.content) : ''
  if (!content || content.length > CONTENT_LIMIT) throw problem(`记忆内容必须是 1 到 ${CONTENT_LIMIT} 字的文本。`)
  const type = value.type ?? null
  if (type !== null && !TYPES.includes(type)) throw problem('type 必须是 user、feedback、project 或 reference。')
  const durability = value.durability ?? 'permanent'
  if (!['permanent', 'temporary'].includes(durability)) throw problem('durability 必须是 permanent 或 temporary。')
  const expires = durability === 'temporary' ? Date.parse(value.expiresAt) : NaN
  if (durability === 'temporary' && !Number.isFinite(expires)) throw problem('临时记忆必须带有效的 expiresAt。')
  if (value.workspace != null && (typeof value.workspace !== 'string' || !value.workspace)) throw problem('workspace 必须是工作区路径或 null。')
  if (containsCredential(value.workspace)) throw problem('工作区不能含凭据。')
  const scope = 'scope' in input ? value.scope : ('workspace' in input ? (value.workspace ? 'workspace' : 'account') : (value.scope ?? (value.workspace ? 'workspace' : 'account')))
  if (!['account', 'workspace'].includes(scope)) throw problem('scope 必须是 account 或 workspace。')
  if (scope === 'workspace' && !value.workspace) throw problem('workspace 范围必须带工作区路径。')
  if (scope === 'account' && value.workspace) throw problem('账号范围不能带工作区路径。')
  if (value.isCore !== undefined && typeof value.isCore !== 'boolean') throw problem('isCore 必须为布尔值。')
  const isCore = value.isCore ?? (['user', 'feedback'].includes(type) && durability === 'permanent' && scope === 'account')
  const status = value.status ?? 'active'
  if (!STATUSES.includes(status)) throw problem('status 必须是 active 或 disabled。')
  if (isCore && (scope !== 'account' || durability !== 'permanent')) throw problem('核心偏好必须是账号级永久记忆。')
  return { content, type, scope, isCore, durability, expiresAt: durability === 'temporary' ? new Date(expires).toISOString() : null, workspace: value.workspace || null, status }
}

const ORIGIN_LABELS = { manual: '手动添加', conversation: '对话中记住', auto: '自动记住' }

/**
 * A user-added item (manual and pinned) or, with `origin: 'conversation'`, one the memory tool
 * saved at the user's request in session `source` (`'auto'`: automatic extraction from it).
 * Placed first, as the page lists newest first.
 * The one write entry for every caller: content on the "不要记住" list (same text after trim) is
 * refused with 409, and an active item with the same content in the same workspace (both null
 * included) is returned as `{ item, created: false }` instead of adding another.
 * `pendingOf` names the pinned item this one would replace: it is stored as pending (待确认),
 * outside every prompt and search, and deduplicated against that item's other pending ones.
 * @returns {{ item: object, created: boolean }}
 */
export function createItem(home, input, { origin = 'manual', source = null, pendingOf = null } = {}) {
  const item = fields(input), db = database(home)
  if (pendingOf) item.status = 'pending'
  return transaction(db, () => {
    if (matchesBlocked(db, item.content)) throw problem('这条内容在“不要记住”名单中，不会保存。', 409)
    const same = itemRows(db).find(row => row.content === item.content && (pendingOf
      ? row.status === 'pending' && row.pending_of === pendingOf : row.status === 'active' && row.workspace === item.workspace))
    if (same) return { item: v2Item(same), created: false }
    const id = randomUUID(), now = new Date().toISOString()
    insertItemRow(db, { id, content: item.content, legacy_type: item.type, is_core: item.isCore ? 1 : 0, durability: item.durability, expires_at: item.expiresAt, workspace: item.workspace, scope: item.scope,
      origin, source: sourceKey(db, source), status: item.status, pinned: origin === 'manual' ? 1 : 0, version: 1, created_at: now, updated_at: now,
      position: firstPosition(db) - 1, category: CATEGORY_OF[item.type] ?? '经验约定', source_label: ORIGIN_LABELS[origin], updated_day: today(), pending_of: pendingOf })
    touch(db, now)
    return { item: v2Item(itemRow(db, id)), created: true }
  })
}

// Pending and archived items change only through their own views (resolve, restore).
const ELSEWHERE = { pending: '这条记忆待确认，请在“待确认”视图处理。', archived: '这条记忆已归档，请在“已归档”视图恢复。' }

function current(db, id, version, { editable = false } = {}) {
  if (!Number.isInteger(version)) throw problem('缺少 version，无法确认要修改的版本。')
  const row = itemRow(db, id)
  if (!row) throw problem('记忆不存在。', 404)
  if (editable && !STATUSES.includes(row.status)) throw problem(ELSEWHERE[row.status] ?? '这条记忆当前不能修改。', 409)
  if (row.version !== version) throw problem(`这条记忆已被修改（当前版本 ${row.version}），请刷新后重试。`, 409, { version: row.version })
  return row
}

/**
 * Changing anything but the status counts as a user edit and pins the item; a background
 * writer (automatic extraction) passes `byUser: false` and leaves the item unpinned.
 * Only an active or disabled item changes here: a pending or archived one is refused with 409.
 */
export function updateItem(home, id, input, { byUser = true } = {}) {
  const db = database(home)
  return transaction(db, () => {
    const row = current(db, id, input?.version, { editable: true })
    const item = fields(input, { content: row.content, type: row.legacy_type ?? null, durability: row.durability, expiresAt: row.expires_at, workspace: row.workspace,
      scope: row.scope, isCore: !!row.is_core, status: row.status })
    const previous = v2Item(row)
    const edited = byUser && ['content', 'type', 'durability', 'expiresAt', 'workspace', 'scope', 'isCore'].some(key => item[key] !== previous[key])
    const now = new Date().toISOString()
    changeItemRow(db, id, { content: item.content, type: item.type ?? row.type, legacy_type: item.type ?? row.legacy_type ?? null, durability: item.durability, expires_at: item.expiresAt, workspace: item.workspace,
      scope: item.scope, is_core: item.isCore ? 1 : 0, status: item.status, pinned: edited ? 1 : row.pinned, updated_at: now,
      category: categoryFor(item.type, row), updated_day: today(),
      edited_by_user: edited ? 1 : row.edited_by_user }, { bump: true })
    touch(db, now)
    return v2Item(itemRow(db, id))
  })
}

export const getItem = (home, id) => { const row = itemRow(database(home), id); return row && v2Item(row) }

/**
 * `block` is a forget: the content also joins the "不要记住" list so it is not stored again.
 * Pending items that would replace this one go with it: nothing is left for them to replace.
 */
export function deleteItem(home, id, version, { block = false } = {}) {
  const db = database(home)
  transaction(db, () => {
    const row = current(db, id, version)
    deleteItemRows(db, [...itemRows(db).filter(other => other.pending_of === id).map(other => other.id), id])
    if (block && !matchesBlocked(db, row.content)) {
      db.prepare('INSERT INTO blocked (position, text) SELECT COALESCE(MAX(position), -1) + 1, ? FROM blocked').run(blockedTag(db, row.content))
    }
    touch(db, new Date().toISOString())
  })
}
