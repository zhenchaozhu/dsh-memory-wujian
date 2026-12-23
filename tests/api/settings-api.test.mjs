// The internal API behind the long-term memory settings page: settings, the list with its
// search and filters, import of first-version exports, export, and the page's assets.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../../index.mjs'
import { createItem } from '../../store/memory.mjs'
import { searchMemories } from '../../store/search.mjs'
import { recordUsage } from '../../store/usage.mjs'
import { hostEffects } from '../support/host-effects.mjs'

async function boot(t, now) {
  const home = mkdtempSync(join(tmpdir(), 'memory-settings-api-'))
  let render; const effects = hostEffects()
  apply({ on() {}, logger: { warn() {} }, effect: effects.effect, tools: { register() {} },
    systemPrompt: { section: s => { if (s.name === 'dsh-memory-jzt') render = s.text }, getSectionOrder: () => 0, context() {}, getContextOrder: () => 0 },
    sessions: { get: () => undefined }, sessionPersistence: { stat: async () => undefined } }, { home, now })
  await effects.started()
  t.after(async () => { await effects.stop(); rmSync(home, { recursive: true, force: true }) })
  const endpoint = JSON.parse(readFileSync(join(home, 'memory/plugin-endpoint.json'), 'utf8'))
  const raw = (path, method = 'GET', body) => fetch(`http://127.0.0.1:${endpoint.port}${path}`, { method,
    headers: { 'content-type': 'application/json', 'x-memory-plugin-secret': endpoint.secret },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const call = async (...args) => { const response = await raw(...args); return { status: response.status, body: await response.json() } }
  const add = async item => (await call('/product/memory/items', 'POST', item)).body.item
  const list = async (query = '') => (await call('/product/memory/items' + query)).body
  return { home, call, raw, add, list, prompt: cwd => render({ agent: { session: { id: 's', header: { cwd } } } }) }
}

test('整份兼容接口已删除：GET 与 PUT /product/memory 都返回 404', async t => {
  const { call } = await boot(t)
  assert.equal((await call('/product/memory')).status, 404)
  assert.equal((await call('/product/memory', 'PUT', { memory: { items: [] }, revision: 0 })).status, 404)
})

test('总开关与记忆方式：读取默认值，逐项保存，关闭后不带入，非法值返回 400', async t => {
  const { call, add, prompt } = await boot(t)
  const switches = async (...args) => { const { enabled, mode } = (await call(...args)).body; return { enabled, mode } }
  assert.deepEqual(await switches('/product/memory/settings'), { enabled: true, mode: 'auto' })
  await add({ content: 'S1-核心偏好', type: 'feedback' })
  assert.match(prompt('/w'), /S1-核心偏好/)
  assert.deepEqual(await switches('/product/memory/settings', 'PUT', { enabled: false }), { enabled: false, mode: 'auto' })
  assert.equal(prompt('/w'), '')
  assert.deepEqual(await switches('/product/memory/settings', 'PUT', { mode: 'explicit' }), { enabled: false, mode: 'explicit' })
  assert.equal((await call('/product/memory/settings', 'PUT', { mode: 'bogus' })).status, 400)
  assert.equal((await call('/product/memory/settings', 'PUT', { enabled: 'yes' })).status, 400)
  assert.deepEqual(await switches('/product/memory/settings'), { enabled: false, mode: 'explicit' })
})

test('设置页新增记忆不再提交旧类型字段，插件按范围写入显式字段', async t => {
  const { add } = await boot(t)
  const item = await add({ content: '设置页不再依赖旧类型字段 SCOPE1', workspace: '/workspace/a' })
  assert.deepEqual([item.scope, item.isCore, item.workspace], ['workspace', false, '/workspace/a'])
})

const zero = { promptTokensNoCache: 0, promptTokensCached: 0, completionTokens: 0, reasoningTokens: 0, total: 0 }

test('设置接口返回当天与当月的辅助用量、每日上限和专用模型；provider 与 model 必须同时保存', async t => {
  const { home, call } = await boot(t)
  assert.deepEqual((await call('/product/memory/settings')).body,
    { enabled: true, mode: 'auto', dailyLimit: 100000, provider: null, model: null, idleMs: 120000, usage: { today: zero, month: zero },
      consolidationWindow: { start: '18:00', end: '09:00', weekends: true }, autoConsolidation: true, consolidationTime: '03:00' })
  recordUsage(home, { kind: 'extraction', usage: { inputTokens: 40, cacheReadTokens: 6, outputTokens: 8, reasoningTokens: 3 } })
  const usage = { promptTokensNoCache: 40, promptTokensCached: 6, completionTokens: 5, reasoningTokens: 3, total: 54 }
  assert.deepEqual((await call('/product/memory/settings')).body.usage, { today: usage, month: usage })
  const saved = await call('/product/memory/settings', 'PUT', { dailyLimit: 2000, provider: 'aux-p', model: 'aux-m' })
  assert.equal(saved.status, 200)
  assert.deepEqual([saved.body.dailyLimit, saved.body.provider, saved.body.model], [2000, 'aux-p', 'aux-m'])
  for (const change of [{ provider: 'other' }, { model: 'other' }, { provider: 'other', model: null }, { dailyLimit: -5 }, { dailyLimit: 'many' },
    { enabled: false, provider: 'only' }]) {
    const refused = await call('/product/memory/settings', 'PUT', change)
    assert.equal(refused.status, 400, JSON.stringify(change))
    assert.ok(refused.body.error)
  }
  const kept = (await call('/product/memory/settings')).body
  assert.deepEqual([kept.enabled, kept.dailyLimit, kept.provider, kept.model], [true, 2000, 'aux-p', 'aux-m'], '拒绝时什么都不写')
  const cleared = (await call('/product/memory/settings', 'PUT', { provider: null, model: null })).body
  assert.deepEqual([cleared.provider, cleared.model, cleared.dailyLimit], [null, null, 2000])
})

test('自动整理开关与每日时间：默认开启、03:00，逐项保存后读回；拒绝的修改什么都不写', async t => {
  const { call } = await boot(t)
  const schedule = async (...args) => { const { status, body } = await call(...args); return [status, body.autoConsolidation, body.consolidationTime] }
  assert.deepEqual(await schedule('/product/memory/settings'), [200, true, '03:00'])
  assert.deepEqual(await schedule('/product/memory/settings', 'PUT', { autoConsolidation: false }), [200, false, '03:00'])
  assert.deepEqual(await schedule('/product/memory/settings', 'PUT', { consolidationTime: '04:30' }), [200, false, '04:30'])
  for (const change of [{ consolidationTime: '4:30' }, { consolidationTime: '24:00' }, { consolidationTime: null }, { autoConsolidation: 1 },
    { autoConsolidation: true, consolidationTime: '25:00' }, { autoConsolidation: true, dailyLimit: -1 }]) {
    assert.equal((await call('/product/memory/settings', 'PUT', change)).status, 400, JSON.stringify(change))
  }
  assert.deepEqual(await schedule('/product/memory/settings'), [200, false, '04:30'], '拒绝时什么都不写')
  assert.deepEqual(await schedule('/product/memory/settings', 'PUT', { autoConsolidation: true, consolidationTime: '23:59' }), [200, true, '23:59'])
})

test('插件状态描述返回当天的辅助用量（四个分项与合计）和每日上限', async t => {
  const { home, call } = await boot(t)
  const status = (await call('/product/memory-plugin/status')).body
  assert.deepEqual(status.usage, { today: zero, dailyLimit: 100000 })
  recordUsage(home, { kind: 'extraction', usage: { inputTokens: 40, cacheReadTokens: 6, outputTokens: 8, reasoningTokens: 3 } })
  await call('/product/memory/settings', 'PUT', { dailyLimit: 2000 })
  assert.deepEqual((await call('/product/memory-plugin/status')).body.usage,
    { today: { promptTokensNoCache: 40, promptTokensCached: 6, completionTokens: 5, reasoningTokens: 3, total: 54 }, dailyLimit: 2000 })
})

test('空闲时间：没有配置时为 120000；只接受不小于 1000 的整数，拒绝时不写入', async t => {
  const { call } = await boot(t)
  assert.equal((await call('/product/memory/settings')).body.idleMs, 120000)
  for (const idleMs of [999, 1500.5, '2000', null, -1]) {
    assert.equal((await call('/product/memory/settings', 'PUT', { idleMs })).status, 400, JSON.stringify(idleMs))
  }
  assert.equal((await call('/product/memory/settings', 'PUT', { idleMs: 1000 })).body.idleMs, 1000)
  assert.equal((await call('/product/memory/settings')).body.idleMs, 1000)
})

test('列表返回 v2 字段并标出核心偏好；可按类型、适用范围、状态筛选', async t => {
  const { call, add, list } = await boot(t)
  const u4 = await add({ content: 'U4-身份背景', type: 'user' })
  const u3 = await add({ content: 'U3-项目条目', type: 'project', workspace: '/w1' })
  const u1 = await add({ content: 'U1-临时资料', type: 'reference', durability: 'temporary', expiresAt: '2099-01-01T00:00:00.000Z' })
  const u2 = await add({ content: 'U2-核心偏好', type: 'feedback' })
  await call('/product/memory/items/' + u4.id, 'PATCH', { version: u4.version, status: 'disabled' })
  const all = await list()
  assert.deepEqual(all.items.map(item => item.id), [u2.id, u1.id, u3.id, u4.id])
  assert.deepEqual(all.coreIds, [u2.id])
  assert.deepEqual((await list('?type=user')).workspaces, ['/w1'], '范围筛选的选项不随筛选结果变化')
  const first = all.items[1]
  assert.deepEqual([first.type, first.durability, first.expiresAt, first.workspace, first.pinned, first.useCount, first.lastUsedAt],
    ['reference', 'temporary', '2099-01-01T00:00:00.000Z', null, true, 0, null])
  assert.deepEqual((await list('?type=user')).items.map(item => item.id), [u4.id])
  assert.deepEqual((await list('?scope=' + encodeURIComponent('/w1'))).items.map(item => item.id), [u3.id])
  assert.deepEqual((await list('?scope=account')).items.map(item => item.id), [u2.id, u1.id, u4.id])
  assert.deepEqual((await list('?status=disabled')).items.map(item => item.id), [u4.id])
  assert.equal((await call('/product/memory/items?type=bogus')).status, 400)
})

test('过期临时记忆按已停用展示和筛选，不进搜索，也不改写实际状态', async t => {
  const { add, list, call } = await boot(t, () => Date.parse('2020-01-01T00:00:00.000Z'))
  const expired = await add({ content: '到期发票', type: 'reference', durability: 'temporary', expiresAt: '2020-01-01T00:00:00.000Z' })
  const valid = await add({ content: '有效发票', type: 'reference', durability: 'temporary', expiresAt: '2020-01-01T00:00:00.001Z' })
  const disabled = await add({ content: '手动停用', type: 'reference', status: 'disabled' })
  assert.deepEqual((await list()).items.map(item => [item.id, item.status, item.expired]), [
    [disabled.id, 'disabled', false], [valid.id, 'active', false], [expired.id, 'disabled', true],
  ])
  assert.deepEqual((await list('?status=active')).items.map(item => item.id), [valid.id])
  assert.deepEqual((await list('?status=disabled')).items.map(item => item.id), [disabled.id, expired.id])
  assert.deepEqual((await list('?q=发票')).items.map(item => item.id), [valid.id])
  const renewed = await call(`/product/memory/items/${expired.id}`, 'PATCH', { version: expired.version, expiresAt: valid.expiresAt })
  assert.equal(renewed.body.item.status, 'active')
  assert.deepEqual((await list('?status=active')).items.map(item => item.id), [valid.id, expired.id])
})

test('搜索与 searchMemories 同一口径：“日报格式”找到“日报只列变化”，默认筛选下结果与助手检索一致', async t => {
  const { home, add, list } = await boot(t)
  const k1 = await add({ content: '日报只列变化 K1', type: 'reference' })
  await add({ content: '周报用表格', type: 'feedback' })
  const k3 = await add({ content: '日报发群里 K3', type: 'reference' })
  for (const q of ['日报格式', '日报', '变化']) {
    const page = (await list('?q=' + encodeURIComponent(q))).items.map(item => item.id)
    assert.deepEqual(page, searchMemories(home, { query: q, limit: 500 }).map(item => item.id), q)
  }
  assert.ok((await list('?q=' + encodeURIComponent('日报格式'))).items.some(item => item.id === k1.id))
  assert.deepEqual((await list('?q=' + encodeURIComponent('日报') + '&status=disabled')).items, [])
  assert.deepEqual(new Set((await list('?q=' + encodeURIComponent('日报'))).items.map(item => item.id)), new Set([k1.id, k3.id]))
})

test('旧四种 type 值仍可读取、编辑和搜索，编辑不会丢失内部兼容类型', async t => {
  const { call, list } = await boot(t)
  const items = []
  for (const [type, suffix] of [['user', 'U'], ['feedback', 'F'], ['project', 'P'], ['reference', 'R']]) {
    items.push(await (await call('/product/memory/items', 'POST', { content: `旧类型兼容 ${suffix}`, type })).body.item)
  }
  assert.deepEqual((await list()).items.map(item => item.type).sort(), ['feedback', 'project', 'reference', 'user'])
  const reference = items.find(item => item.type === 'reference')
  const updated = await call(`/product/memory/items/${reference.id}`, 'PATCH', {
    version: reference.version, content: '旧类型兼容资料 R2', type: reference.type,
  })
  assert.deepEqual([updated.status, updated.body.item.type, updated.body.item.content], [200, 'reference', '旧类型兼容资料 R2'])
  assert.equal((await list('?q=' + encodeURIComponent('资料 R2'))).items[0].type, 'reference')
})

test('设置页删除即忘记：条目删除，之后同样的内容不能再保存', async t => {
  const { call, add, list } = await boot(t)
  const item = await add({ content: 'F1-要忘记的', type: 'user' })
  assert.equal((await call(`/product/memory/items/${item.id}?version=${item.version}`, 'DELETE')).status, 200)
  assert.deepEqual((await list()).items, [])
  assert.equal((await call('/product/memory/items', 'POST', { content: 'F1-要忘记的', type: 'user' })).status, 409)
})

// The file the first-version page exported: { items } with the first-version item fields.
const firstVersionExport = { items: [
  { id: 'v1', text: 'I1-工作背景', category: '工作背景', project: '', source: '手动添加', sourceId: 'old', updated: '2026-01-02', enabled: true },
  { id: 'v2', text: 'I2-停用的沟通偏好', category: '沟通偏好', project: '旧标签', enabled: false },
  { id: 'v3', text: 'I3-' + '长'.repeat(3997), category: '项目与决策', workspace: '/w1', enabled: true },
] }

test('导入首版导出的文件：类型、旧标签、工作区、启用状态保留，内容最长 5000 字', async t => {
  const { call, list, prompt } = await boot(t)
  const result = await call('/product/memory/import', 'POST', firstVersionExport)
  assert.deepEqual([result.status, result.body], [200, { imported: 3, skipped: 0, errors: [] }])
  const items = (await list()).items
  assert.deepEqual(items.map(item => [item.content.slice(0, 3), item.type, item.status, item.workspace, item.legacyLabel, item.origin, item.durability]), [
    ['I1-', 'user', 'active', null, null, 'import', 'permanent'],
    ['I2-', 'feedback', 'disabled', null, '旧标签', 'import', 'permanent'],
    ['I3-', 'project', 'active', '/w1', null, 'import', 'permanent'],
  ])
  assert.equal(items[2].content.length, 4000)
  assert.ok(items.every(item => !['v1', 'v2', 'v3'].includes(item.id)), '导入的条目使用新 id')
  assert.match(prompt('/w'), /I1-工作背景/)
  assert.equal((await call('/product/memory/import', 'POST', [{ text: 'x'.repeat(5000) }])).status, 200)
  const over = await call('/product/memory/import', 'POST', [{ text: 'y'.repeat(5001) }])
  assert.deepEqual([over.status, over.body.imported, over.body.skipped], [200, 0, 1])
  assert.ok(!(await list()).items.some(item => item.content.startsWith('y')))
  assert.equal((await call('/product/memory/import', 'POST', { nothing: true })).status, 400)
  assert.equal((await call('/product/memory/import', 'POST', 'not a file')).status, 400)
})

test('导入拒绝工作区或临时条目的核心偏好标记', async t => {
  const { call } = await boot(t)
  const result = await call('/product/memory/import', 'POST', { items: [
    { content: '非法工作区核心偏好', scope: 'workspace', workspace: '/w1', isCore: true },
    { content: '非法临时核心偏好', isCore: true, durability: 'temporary', expiresAt: '2099-01-01T00:00:00.000Z' },
  ] })
  assert.deepEqual([result.status, result.body.imported, result.body.skipped], [200, 0, 2])
})

test('导入时有效条目照常导入，无效条目跳过并按序号说明原因（UI-020、Q-17）', async t => {
  const { call, list } = await boot(t)
  const result = await call('/product/memory/import', 'POST', { items: [
    { text: 'A'.repeat(5000) }, { text: 'B'.repeat(5001) }, { text: '正常的一条 C1' }] })
  assert.equal(result.status, 200)
  assert.deepEqual(result.body, { imported: 2, skipped: 1, errors: [{ index: 1, reason: '内容为空或超过 5000 字' }] })
  const contents = (await list()).items.map(item => item.content)
  assert.equal(contents.length, 2)
  assert.ok(contents.includes('A'.repeat(5000)), '5000 字的条目完整导入')
  assert.ok(!contents.some(content => content.startsWith('B')), '5001 字的条目不作为完整条目导入')
  assert.ok(!JSON.stringify(result.body.errors).includes('BBB'), '原因不带条目内容')
})

test('导入超过 500 条时整份拒绝，一条也不写入', async t => {
  const { call, list } = await boot(t)
  const result = await call('/product/memory/import', 'POST', Array.from({ length: 501 }, (_, index) => ({ text: '条目 ' + index })))
  assert.equal(result.status, 400)
  assert.deepEqual((await list()).items, [])
})

test('导入时与已有条目相同或在“不要记住”名单里的内容跳过，不产生重复', async t => {
  const { call, add, list } = await boot(t)
  await add({ content: '日报只列变化 K1', type: 'reference' })
  const gone = await add({ content: '已忘记的内容', type: 'user' })
  await call(`/product/memory/items/${gone.id}?version=1`, 'DELETE')
  const result = await call('/product/memory/import', 'POST', { items: [{ text: '日报只列变化 K1' }, { text: '已忘记的内容' }, { text: '新内容' }] })
  assert.deepEqual(result.body, { imported: 1, skipped: 2, errors: [] })
  assert.deepEqual((await list()).items.map(item => item.content).sort(), ['新内容', '日报只列变化 K1'])
})

test('导出后导入到空账号，条目内容、类型、适用范围、状态与行为来源一致', async t => {
  const a = await boot(t), b = await boot(t)
  await a.add({ content: 'E1-身份', type: 'user' })
  await a.add({ content: 'E2-项目', type: 'project', workspace: '/w1' })
  await a.add({ content: 'E3-临时', type: 'reference', durability: 'temporary', expiresAt: '2099-02-01T00:00:00.000Z' })
  createItem(a.home, { content: 'E4-自动来源' }, { origin: 'auto', source: 'session-E4' })
  const exported = await a.call('/product/memory/export')
  assert.equal(exported.status, 200)
  assert.equal(exported.body.items.length, 4)
  assert.equal((await b.call('/product/memory/import', 'POST', exported.body)).body.imported, 4)
  const shape = items => items.map(({ content, type, workspace, status, durability, expiresAt, origin, source }) => ({ content, type, workspace, status, durability, expiresAt, origin, source }))
  assert.deepEqual(shape((await b.list()).items), shape((await a.list()).items))
})

test('导入严格拒绝非法核心标记、状态、来源和来源标识', async t => {
  const { call, list } = await boot(t)
  const result = await call('/product/memory/import', 'POST', { items: [
    { content: '非法核心标记', isCore: 'true' },
    { content: '非法状态', status: 'paused' },
    { content: '非法来源', origin: 'legacy' },
    { content: '非法来源标识', source: 42 },
    { content: '有效条目', origin: 'auto', source: 'session-valid' },
  ] })
  assert.equal(result.status, 200)
  assert.deepEqual([result.body.imported, result.body.skipped], [1, 4])
  assert.equal((await list()).items[0].source, 'session-valid')
})

test('设置页资源：构建产物存在时按类型返回，缺失时返回明确错误', async t => {
  const { uiAsset } = await import('../../api/ui-assets.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'memory-ui-dist-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const missing = uiAsset('element.js', dir)
  assert.equal(missing.status, 503)
  assert.match(missing.error, /设置页资源缺失.*npm run build/)
  writeFileSync(join(dir, 'memory-settings.js'), 'export {}')
  writeFileSync(join(dir, 'memory-settings.css'), '.jzt-mem-root{}')
  assert.deepEqual(uiAsset('element.js', dir), { status: 200, type: 'text/javascript; charset=utf-8', body: Buffer.from('export {}') })
  assert.equal(uiAsset('element.css', dir).type, 'text/css; charset=utf-8')
  assert.equal(uiAsset('other.js', dir).status, 404)
  // Through the internal API the same rule applies to the packaged ui/dist.
  const { raw } = await boot(t)
  const served = await raw('/product/memory/ui/element.js')
  const built = uiAsset('element.js')
  assert.equal(served.status, built.status)
  if (built.status === 200) assert.equal(served.headers.get('content-type'), 'text/javascript; charset=utf-8')
  else assert.match((await served.json()).error, /设置页资源缺失/)
})
