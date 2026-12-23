// An in-memory stand-in for the internal API (ui/api.js) used by the page tests. Like the
// plugin it compares each item's own version and answers a stale write with a 409.
const fail = (message, status, extra) => Object.assign(new Error(message), { status }, extra)
const copy = value => JSON.parse(JSON.stringify(value))
/** Steps 3 and 4 as the plugin's preview names them. */
export const PREVIEW_MODEL_STEPS = [{ reason: 'similarity', label: '相似合并', note: '需调用模型，执行时确定' },
  { reason: 'filed', label: '归入领域', note: '需调用模型，执行时确定' }]

export function item(fields) {
  return { durability: 'permanent', expiresAt: null, workspace: null, origin: 'manual', source: null, status: 'active',
    pinned: false, version: 1, legacyLabel: null, useCount: 0, lastUsedAt: null, createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z', ...fields }
}

// The fields the plugin's settings PUT knows (api/memory-routes.mjs SETTINGS_FIELDS).
const SETTINGS_FIELDS = ['enabled', 'mode', 'provider', 'model', 'dailyLimit', 'idleMs', 'consolidationWindow', 'autoConsolidation', 'consolidationTime']

/**
 * Like the plugin's settings PUT (ticket 09 contract for consolidationWindow): provider and model only
 * together; a field the plugin does not know (the retired `vector` among them, ADR-0005) is refused.
 * A refused change writes nothing.
 */
function saveSettings(settings, change) {
  if ('provider' in change || 'model' in change) {
    if (!change.provider !== !change.model) throw fail('辅助模型的提供方和名称要同时填写或同时清空。', 400)
  }
  if (change.dailyLimit !== undefined && !(Number.isSafeInteger(change.dailyLimit) && change.dailyLimit >= 0)) throw fail('每日用量上限必须是不小于 0 的整数。', 400)
  if (change.consolidationTime !== undefined && !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(change.consolidationTime)) throw fail('每日时间格式应为 HH:mm。', 400)
  const unknown = Object.keys(change).find(key => !SETTINGS_FIELDS.includes(key))
  if (unknown) throw fail(`设置里没有 ${unknown}。`, 400)
  const { consolidationWindow, ...rest } = change
  Object.assign(settings, rest)
  if (consolidationWindow) settings.consolidationWindow = { ...settings.consolidationWindow, ...consolidationWindow }
}

/**
 * `store` may be shared by two pages (two windows). `hold` makes the next writes wait until
 * `release()`; `unavailable` makes every call fail as a failed migration does; `listError` makes
 * the item list fail with a 500 and that message; `pendingError` (`{ status, message }`) makes the
 * pending read fail alone; `createError` (`{ status, message }`) makes adding an item fail. `models` is what settings?models=1 lists (`[{ provider, name, models: [{ id, name }] }]`),
 * `modelsError` makes that read fail with a 500. `status` is the plugin status description's
 * consolidation part, or a function of the current settings returning it. `preview` is what the
 * consolidation preview answers (`{ checked, items, counts, modelSteps }`). `store.itemCap` is 条目上限 (default 256),
 * which the item list reports as exceeded once more items than that are active (the core preferences not counted).
 */
export function createStore(items = [], { coreIds = [], settings = {}, pending = [], archived = [], runs = [], models = [], status = { consolidation: { canUseModel: true } },
  preview = { checked: items.length, items: [], counts: { exact: 0, expired: 0, unused: 0, overflow: 0 }, modelSteps: PREVIEW_MODEL_STEPS } } = {}) {
  const store = { items: items.map(copy), coreIds, settings: { enabled: true, mode: 'auto', ...copy(settings) }, calls: [], held: [], hold: false, unavailable: null,
    listError: null, pendingError: null, createError: null, models: copy(models), modelsError: null, pending: copy(pending), archived: copy(archived), runs: copy(runs), status,
    preview: copy(preview), itemCap: 256 }
  store.release = () => { const held = store.held.splice(0); held.forEach(done => done()) }
  /** End the running consolidation run with `fields` (status, counts, usage, error). */
  store.finish = fields => Object.assign(store.runs[0], { status: 'done', endedAt: new Date().toISOString() }, copy(fields))
  store.api = () => {
    const read = async () => { if (store.unavailable) throw fail(store.unavailable, 503) }
    const gate = async () => {
      await read()
      if (store.hold) await new Promise(done => store.held.push(done))
    }
    const find = id => { const found = store.items.find(entry => entry.id === id); if (!found) throw fail('记忆不存在。', 404); return found }
    const check = (found, version) => { if (found.version !== version) throw fail(`这条记忆已被修改（当前版本 ${found.version}），请刷新后重试。`, 409, { version: found.version }) }
    return {
      // `{ models: true }` is GET settings?models=1: the settings plus `store.models`, or `modelsError` as a 500.
      async settings(options = {}) {
        store.calls.push(options.models ? ['settings', { models: true }] : ['settings']); if (store.unavailable) throw fail(store.unavailable, 503)
        if (!options.models) return copy(store.settings)
        if (store.modelsError) throw fail(store.modelsError, 500)
        return { ...copy(store.settings), models: copy(store.models) }
      },
      async saveSettings(change) {
        store.calls.push(['saveSettings', copy(change)]); await gate()
        saveSettings(store.settings, copy(change))
        return copy(store.settings)
      },
      // Pending items: `store.pending` holds `{ pending, originalId }`, the originals are in `store.items`.
      async pending() {
        store.calls.push(['pending']); await read()
        if (store.pendingError) throw fail(store.pendingError.message, store.pendingError.status)
        return copy(store.pending.filter(entry => store.items.some(found => found.id === entry.originalId))
          .map(entry => ({ pending: entry.pending, original: store.items.find(found => found.id === entry.originalId) })))
      },
      async resolvePending(id, choice, version) {
        store.calls.push(['resolvePending', id, choice, version]); await gate()
        const entry = store.pending.find(found => found.pending.id === id)
        const original = entry && store.items.find(found => found.id === entry.originalId)
        if (!original) throw fail('这条待确认的记忆已处理或不存在。', 404)
        if (original.version !== version) throw fail(`原记忆已被修改（当前版本 ${original.version}），请刷新后重试。`, 409, { version: original.version })
        if (choice === 'replace') {
          const { content, type, durability, expiresAt } = entry.pending
          Object.assign(original, { content, type, durability, expiresAt, version: original.version + 1 })
        }
        store.pending = store.pending.filter(found => found !== entry)
        return copy(original)
      },
      // Archived items: `store.archived` holds the plugin's `{ id, reason, targetId, batchId, archivedAt, deleteAt, item }`.
      async archived() { store.calls.push(['archived']); await read(); return copy(store.archived) },
      async restore(id) {
        store.calls.push(['restore', id]); await gate()
        const entry = store.archived.find(found => found.id === id)
        if (!entry) throw fail('没有这条已归档的记忆。', 404)
        store.archived = store.archived.filter(found => found !== entry)
        const restored = { ...entry.item, status: 'active', pinned: true, version: entry.item.version + 2 }
        store.items.unshift(restored)
        return copy(restored)
      },
      // Consolidation runs, newest first; a run stays running until the test calls `finish()`.
      async consolidate() {
        store.calls.push(['consolidate']); await gate()
        if (store.runs[0]?.status === 'running') throw fail('记忆整理正在进行。', 409)
        const id = (store.runs[0]?.id ?? 0) + 1
        store.runs.unshift({ id, trigger: 'manual', status: 'running', startedAt: new Date().toISOString(), endedAt: null, checked: store.items.length,
          archived: { exact: 0, expired: 0, similarity: 0, llm: 0, unused: 0, overflow: 0 }, purged: 0, usage: { promptTokensNoCache: 0, promptTokensCached: 0, completionTokens: 0, reasoningTokens: 0 }, error: null })
        return { id }
      },
      async runs() { store.calls.push(['runs']); await read(); return copy(store.runs) },
      // The next run's preview, `store.preview`; 409 while a run is going, as the plugin answers.
      async previewConsolidation() {
        store.calls.push(['previewConsolidation']); await read()
        if (store.runs[0]?.status === 'running') throw fail('已有整理在运行。', 409)
        return copy(store.preview)
      },
      // The plugin status description (GET /product/memory-plugin/status), consolidation part from `store.status`.
      async status() {
        store.calls.push(['status']); await read()
        const part = typeof store.status === 'function' ? store.status(store.settings) : store.status
        return { uiApiVersion: 1, loaded: true, migration: { state: 'done' }, ...copy(part) }
      },
      async list(query = {}) {
        store.calls.push(['list', copy(query)])
        if (store.unavailable) throw fail(store.unavailable, 503)
        if (store.listError) throw fail(store.listError, 500)
        const items = store.items.filter(entry => (!query.type || entry.type === query.type) && (!query.status || entry.status === query.status)
          && (!query.scope || (query.scope === 'account' ? entry.workspace === null : entry.workspace === query.scope))
          && (!query.q || entry.content.includes(query.q)))
        const workspaces = [...new Set(store.items.map(entry => entry.workspace).filter(Boolean))].sort()
        return { items: copy(items), coreIds: [...store.coreIds], workspaces, itemCap: store.itemCap,
          capReached: store.items.filter(entry => entry.status === 'active' && !store.coreIds.includes(entry.id)).length > store.itemCap }
      },
      async create(input) {
        store.calls.push(['create', copy(input)]); await gate()
        if (store.createError) throw fail(store.createError.message, store.createError.status)
        const created = item({ id: 'n' + (store.items.length + 1), pinned: true, ...input })
        store.items.unshift(created)
        return copy(created)
      },
      async update(id, version, change) {
        store.calls.push(['update', id, version, copy(change)]); await gate()
        const found = find(id); check(found, version)
        const edited = Object.keys(change).some(key => key !== 'status')
        Object.assign(found, change, { version: found.version + 1, pinned: found.pinned || edited })
        return copy(found)
      },
      async forget(id, version) {
        store.calls.push(['forget', id, version]); await gate()
        check(find(id), version)
        store.items = store.items.filter(entry => entry.id !== id)
      },
      async importFile(file) {
        store.calls.push(['importFile', copy(file)]); await gate()
        const list = Array.isArray(file) ? file : file?.items
        if (!Array.isArray(list) || !list.length) throw fail('请选择有效的记忆导出文件：需要包含记忆条目。', 400)
        // Like the plugin: an item whose content is empty or over 5000 characters is skipped.
        const valid = list.filter(entry => { const text = String(entry.text ?? entry.content ?? '').trim(); return text && text.length <= 5000 })
        valid.forEach((entry, index) => store.items.push(item({ id: 'i' + index, content: entry.text ?? entry.content, type: 'feedback', origin: 'import' })))
        return { imported: valid.length, skipped: list.length - valid.length, errors: [] }
      },
      async exportFile() { store.calls.push(['exportFile']); return { version: 2, items: copy(store.items) } },
      // Like the plugin's index preview: the core preferences and a section text naming the inbox.
      async preview(workspace = '') {
        store.calls.push(['preview', workspace]); await read()
        if (store.previewError) throw fail(store.previewError, 500)
        if (!store.settings.enabled) return { enabled: false, reason: '长期记忆已关闭，对话不会带入任何记忆。', core: [], domains: [], text: '' }
        const active = store.items.filter(entry => entry.status === 'active' && (entry.workspace === null || entry.workspace === workspace))
        const core = active.filter(entry => store.coreIds.includes(entry.id)).map(({ id, content }) => ({ id, content }))
        const domains = [], lines = core.map(entry => '- ' + entry.content)
        for (const scope of ['workspace', 'account']) {
          const items = active.filter(entry => (entry.workspace ? 'workspace' : 'account') === scope)
          if (!items.length) continue
          const count = items.filter(entry => !store.coreIds.includes(entry.id)).length
          if (count) domains.push({ scope, name: '新记忆', count })
          lines.push(scope === 'workspace' ? '## 当前工作区' : '## 账号级', `- 新记忆 · ${items.length} 条 → ${scope}/_inbox.md`)
        }
        return { enabled: true, core, domains, text: lines.length ? '# 长期记忆\n\n' + lines.join('\n') : '' }
      },
    }
  }
  return store
}
