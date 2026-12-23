// Long-term memory items in the store: one-item writes that compare each item's own version.
// What a prompt brings in is store/injection.mjs.
import { blockedTag, matchesBlocked, containsCredential, sourceKey } from './credential-keys.mjs'
import { redactCredentialLiterals } from './credentials.mjs'
import { randomUUID } from 'node:crypto'
import { database, transaction } from './db.mjs'
import { CATEGORY_OF, problem, today } from './compat.mjs'

const TYPES = ['user', 'feedback', 'project', 'reference']
const STATUSES = ['active', 'disabled']
const CONTENT_LIMIT = 500
// 条目上限: automatic extraction adds no item once this many are active (config.extraction.itemCap overrides it).
// Not the first version's ITEM_LIMIT (store/compat.mjs), which bounds its import only.
export const ITEM_CAP = 2000

/** Whether the account's active items (disabled, pending and archived ones not counted) have reached `cap`. */
export const capReached = (home, cap = ITEM_CAP) =>
  database(home).prepare("SELECT COUNT(*) AS n FROM memories WHERE status = 'active'").get().n >= cap

export const v2Item = row => ({
  id: row.id, content: row.content, type: row.type, durability: row.durability, expiresAt: row.expires_at, workspace: row.workspace,
  origin: row.origin, source: row.source, status: row.status, pinned: !!row.pinned, version: row.version, legacyLabel: row.legacy_label,
  useCount: row.use_count, lastUsedAt: row.last_used_at, createdAt: row.created_at, updatedAt: row.updated_at,
  pendingOf: row.pending_of ?? null,
})

// The settings row's revision still moves with every item write; nothing compares it any more.
export const touch = (db, now) => db.prepare('UPDATE settings SET revision = revision + 1, updated_at = ? WHERE id = 1').run(now)
/** The first-version category for `row` written with `type`: kept while the type stays, else the type's own. */
export const categoryFor = (type, row) => type === row.type ? row.category : CATEGORY_OF[type]

export const listItems = home => database(home).prepare('SELECT * FROM memories ORDER BY position').all().map(v2Item)

function fields(input, base = {}) {
  if (!input || typeof input !== 'object') throw problem('请求体必须是对象。')
  const value = { ...base, ...Object.fromEntries(['content', 'type', 'durability', 'expiresAt', 'workspace', 'status'].filter(key => key in input).map(key => [key, input[key]])) }
  const content = typeof value.content === 'string' ? redactCredentialLiterals(value.content) : ''
  if (!content || content.length > CONTENT_LIMIT) throw problem(`记忆内容必须是 1 到 ${CONTENT_LIMIT} 字的文本。`)
  if (!TYPES.includes(value.type)) throw problem('type 必须是 user、feedback、project 或 reference。')
  const durability = value.durability ?? 'permanent'
  if (!['permanent', 'temporary'].includes(durability)) throw problem('durability 必须是 permanent 或 temporary。')
  const expires = durability === 'temporary' ? Date.parse(value.expiresAt) : NaN
  if (durability === 'temporary' && !Number.isFinite(expires)) throw problem('临时记忆必须带有效的 expiresAt。')
  if (value.workspace != null && (typeof value.workspace !== 'string' || !value.workspace)) throw problem('workspace 必须是工作区路径或 null。')
  if (containsCredential(value.workspace)) throw problem('工作区不能含凭据。')
  const status = value.status ?? 'active'
  if (!STATUSES.includes(status)) throw problem('status 必须是 active 或 disabled。')
  return { content, type: value.type, durability, expiresAt: durability === 'temporary' ? new Date(expires).toISOString() : null, workspace: value.workspace || null, status }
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
 * An automatic item (`origin: 'auto'`) that would be a new active or pending one is refused with 409
 * once `cap` items are active (条目上限): a runaway extraction must not pile up 待确认 items either.
 * Pending items are not counted toward the cap.
 * Every other origin is the user's explicit save and never checked.
 * @returns {{ item: object, created: boolean }}
 */
export function createItem(home, input, { origin = 'manual', source = null, pendingOf = null, cap = ITEM_CAP } = {}) {
  const item = fields(input), db = database(home)
  if (pendingOf) item.status = 'pending'
  return transaction(db, () => {
    if (matchesBlocked(db, item.content)) throw problem('这条内容在“不要记住”名单中，不会保存。', 409)
    const same = pendingOf
      ? db.prepare("SELECT * FROM memories WHERE status = 'pending' AND content = ? AND pending_of = ? LIMIT 1").get(item.content, pendingOf)
      : db.prepare("SELECT * FROM memories WHERE status = 'active' AND content = ? AND workspace IS ? ORDER BY position LIMIT 1").get(item.content, item.workspace)
    if (same) return { item: v2Item(same), created: false }
    if (origin === 'auto' && (item.status === 'active' || item.status === 'pending') && capReached(home, cap)) throw problem(`启用中的记忆已达 ${cap} 条，自动记住已暂停。`, 409)
    const id = randomUUID(), now = new Date().toISOString()
    const position = (db.prepare('SELECT MIN(position) AS first FROM memories').get().first ?? 0) - 1
    db.prepare(`INSERT INTO memories (id, content, type, durability, expires_at, workspace, origin, source, status, pinned, version,
      created_at, updated_at, position, category, source_label, updated_day, pending_of) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, item.content, item.type, item.durability, item.expiresAt, item.workspace, origin, sourceKey(db, source), item.status, origin === 'manual' ? 1 : 0,
        now, now, position, CATEGORY_OF[item.type], ORIGIN_LABELS[origin], today(), pendingOf)
    touch(db, now)
    return { item: v2Item(db.prepare('SELECT * FROM memories WHERE id = ?').get(id)), created: true }
  })
}

// Pending and archived items change only through their own views (resolve, restore).
const ELSEWHERE = { pending: '这条记忆待确认，请在“待确认”视图处理。', archived: '这条记忆已归档，请在“已归档”视图恢复。' }

function current(db, id, version, { editable = false } = {}) {
  if (!Number.isInteger(version)) throw problem('缺少 version，无法确认要修改的版本。')
  const row = db.prepare('SELECT * FROM memories WHERE id = ?').get(id)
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
    const item = fields(input, { content: row.content, type: row.type, durability: row.durability, expiresAt: row.expires_at, workspace: row.workspace, status: row.status })
    const edited = byUser && ['content', 'type', 'durability', 'expiresAt', 'workspace'].some(key => item[key] !== v2Item(row)[key])
    const now = new Date().toISOString()
    db.prepare(`UPDATE memories SET content = ?, type = ?, durability = ?, expires_at = ?, workspace = ?, status = ?, pinned = ?, version = version + 1,
      updated_at = ?, category = ?, updated_day = ?, edited_by_user = ? WHERE id = ?`).run(item.content, item.type, item.durability, item.expiresAt,
      item.workspace, item.status, edited ? 1 : row.pinned, now, categoryFor(item.type, row), today(), edited ? 1 : row.edited_by_user, id)
    touch(db, now)
    return v2Item(db.prepare('SELECT * FROM memories WHERE id = ?').get(id))
  })
}

export const getItem = (home, id) => { const row = database(home).prepare('SELECT * FROM memories WHERE id = ?').get(id); return row && v2Item(row) }

/**
 * `block` is a forget: the content also joins the "不要记住" list so it is not stored again.
 * Pending items that would replace this one go with it: nothing is left for them to replace.
 */
export function deleteItem(home, id, version, { block = false } = {}) {
  const db = database(home)
  transaction(db, () => {
    const row = current(db, id, version)
    db.prepare('DELETE FROM memories WHERE pending_of = ?').run(id)
    db.prepare('DELETE FROM memories WHERE id = ?').run(id)
    if (block && !matchesBlocked(db, row.content)) {
      db.prepare('INSERT INTO blocked (position, text) SELECT COALESCE(MAX(position), -1) + 1, ? FROM blocked').run(blockedTag(db, row.content))
    }
    touch(db, new Date().toISOString())
  })
}
