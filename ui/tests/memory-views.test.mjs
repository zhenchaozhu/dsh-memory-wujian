// Page tests for the settings page's pending and archived views, consolidation and usage
// (ticket 11), against a mocked internal API.
process.env.TZ = 'Asia/Shanghai'
import test from 'node:test'
import assert from 'node:assert/strict'
import { byClass, byLabel, button, click, findAll, input, press, settle, textOf } from './page-harness.mjs'
import { PREVIEW_MODEL_STEPS, createStore, item } from './fake-api.mjs'
import { PENDING, SETTINGS, has, memoryRow, open, parts, section, showTab, tab, tabLabel, until, view } from './views-fixture.mjs'

test('列表分记忆、待确认、已归档三个视图，可以切换', async t => {
  const { root } = open(t)
  await settle()
  assert.deepEqual(findAll(byLabel(root, '记忆视图'), node => node.props.role === 'tab').map(tabLabel), ['记忆', '待确认', '已归档'])
  assert.equal(tab(root, '记忆').props['aria-selected'], 'true')
  assert.ok(memoryRow(root, 'PA'))
  await view(root, '待确认')
  assert.equal(memoryRow(root, 'PA'), undefined)
  await view(root, '已归档')
  await view(root, '记忆')
  assert.ok(memoryRow(root, 'PA'))
})

test('待确认并列显示原条目和新内容；保留原记忆后待确认消失，记忆中原条目不变', async t => {
  const { root, store, events } = open(t)
  await settle()
  await view(root, '待确认')
  const [pair] = byClass(root, 'jzt-mem-pair')
  has(textOf(pair), '原记忆', '汇报用列表 PA', '新内容', '汇报用表格 PB')
  button(pair, '改用新内容')
  await click(pair, '保留原记忆')
  assert.deepEqual(store.calls.find(call => call[0] === 'resolvePending'), ['resolvePending', 'q1', 'keep', 3])
  assert.equal(byClass(root, 'jzt-mem-pair').length, 0)
  has(textOf(root), '没有待确认的记忆')
  assert.ok(events.notify.includes('已保留原记忆'))
  await view(root, '记忆')
  assert.ok(memoryRow(root, 'PA'))
  assert.equal(memoryRow(root, 'PB'), undefined)
})

test('改用新内容后，记忆中原条目显示新内容并标明整理时不会改写', async t => {
  const { root, store, events } = open(t)
  await settle()
  await view(root, '待确认')
  await click(byClass(root, 'jzt-mem-pair')[0], '改用新内容')
  assert.deepEqual(store.calls.find(call => call[0] === 'resolvePending'), ['resolvePending', 'q1', 'replace', 3])
  assert.ok(events.notify.includes('已改用新内容'))
  await view(root, '记忆')
  has(textOf(memoryRow(root, 'PB')), '汇报用表格 PB', '整理时不会改写')
  assert.equal(memoryRow(root, 'PA'), undefined)
})

test('原条目已在别处修改时，处理待确认收到冲突提示，并显示最新的原条目', async t => {
  const { root, store, events } = open(t)
  await settle()
  await view(root, '待确认')
  Object.assign(store.items.find(entry => entry.id === 'p1'), { content: '汇报用列表 PA2', version: 4 })
  await click(byClass(root, 'jzt-mem-pair')[0], '改用新内容')
  assert.ok(events.notify.includes('原记忆已在别处修改，已刷新为最新内容，请重新选择。'), JSON.stringify(events.notify))
  assert.equal(store.items.find(entry => entry.id === 'p1').content, '汇报用列表 PA2')
  has(textOf(byClass(root, 'jzt-mem-pair')[0]), '汇报用列表 PA2', '汇报用表格 PB')
  await click(byClass(root, 'jzt-mem-pair')[0], '保留原记忆')
  assert.deepEqual(store.calls.filter(call => call[0] === 'resolvePending').at(-1), ['resolvePending', 'q1', 'keep', 4])
  // Resolved elsewhere meanwhile: the pending item is gone.
  store.pending = [{ pending: { ...PENDING, id: 'q2' }, originalId: 'p1' }]
  await view(root, '记忆'); await view(root, '待确认')
  store.pending = []
  await click(byClass(root, 'jzt-mem-pair')[0], '保留原记忆')
  assert.ok(events.notify.includes('这条待确认的记忆已处理或原记忆已删除'))
  assert.equal(byClass(root, 'jzt-mem-pair').length, 0)
})

test('已归档显示原文、归档原因、合并去向和时间；恢复后回到记忆视图，标明整理时不会改写', async t => {
  const { root, store, events } = open(t)
  await settle()
  await view(root, '已归档')
  const [similar, expired] = byClass(root, 'jzt-mem-archived')
  has(textOf(similar), '周报请用表格 S2m', '相似合并', '合并到：周报用表格列出改动 S1m S2m', '2026-12-02 09:30')
  has(textOf(expired), '本周五前交发票 X3m', '已过期', '没有合并去向')
  await click(expired, '恢复')
  assert.deepEqual(store.calls.find(call => call[0] === 'restore'), ['restore', 'a2'])
  assert.ok(events.notify.includes('已恢复，可在“记忆”中查看'))
  assert.equal(byClass(root, 'jzt-mem-archived').length, 1)
  await view(root, '记忆')
  has(textOf(memoryRow(root, 'X3m')), '本周五前交发票 X3m', '整理时不会改写')
  // Restored elsewhere meanwhile.
  await view(root, '已归档')
  store.archived = []
  await click(byClass(root, 'jzt-mem-archived')[0], '恢复')
  assert.ok(events.notify.includes('没有这条已归档的记忆。'))
  has(textOf(root), '没有已归档的记忆')
})
test('已归档视图写明“已归档保留 30 天”；距删除不足 7 天的条目标明剩余天数，其余不标', async t => {
  const DAY = 864e5, now = Date.now(), at = offset => new Date(now + offset).toISOString()
  const entry = (id, content, deleteIn) => ({ id, reason: 'exact', targetId: null, batchId: 'b1', archivedAt: at(deleteIn - 30 * DAY),
    deleteAt: at(deleteIn), item: item({ id, content }) })
  const archived = [entry('r1', '归档 23 天 R23', 7 * DAY - 60000), entry('r2', '归档 29 天半 R29', DAY / 2), entry('r3', '归档 10 天 R10', 20 * DAY)]
  const { root } = open(t, { store: createStore([], { settings: SETTINGS, archived }) })
  await settle()
  await view(root, '已归档')
  has(textOf(root), '已归档保留 30 天')
  const [r23, r29, r10] = byClass(root, 'jzt-mem-archived')
  has(textOf(r23), '归档 23 天 R23', '剩余 7 天')
  has(textOf(r29), '剩余 1 天')
  assert.ok(!textOf(r10).includes('剩余'), '离删除还远的条目不标剩余天数')
})

test('自动整理关闭时，已归档视图说明下次整理时才删除，不标剩余天数', async t => {
  const DAY = 864e5, now = Date.now(), at = offset => new Date(now + offset).toISOString()
  const archived = [{ id: 'r1', reason: 'exact', targetId: null, batchId: 'b1', archivedAt: at(-29 * DAY), deleteAt: at(DAY),
    item: item({ id: 'r1', content: '归档 29 天 R29' }) }]
  const { root } = open(t, { store: createStore([], { settings: { ...SETTINGS, autoConsolidation: false }, archived }) })
  await settle()
  await view(root, '已归档')
  has(textOf(root), '自动整理已关闭，超过 30 天的归档会在下次整理时删除')
  assert.ok(!textOf(root).includes('剩余'), '自动整理关闭时不标剩余天数')
})

test('记忆整理显示上次整理的时间和结果；整理记录逐条显示时间、触发方式、状态、检查条数、各类归档条数、重排领域与主题的调整、用量和错误', async t => {
  const { root } = open(t)
  await settle()
  await showTab(root, '设置')
  const panel = section(root, '记忆整理')
  has(textOf(panel), '上次整理：2026-12-02 18:00 · 已完成', '精确重复 1 · 已过期 1 · 相似合并 2 · 模型压缩 6 · 长期未用 4 · 超出上限 5 · 到期删除 3')
  has(textOf(panel), '30 天没读过或启用中超过 256 条时，最少使用的会被归档（核心偏好除外）')
  assert.equal(byClass(panel, 'jzt-mem-run').length, 0)
  await click(panel, '整理记录')
  const [latest, failed] = byClass(panel, 'jzt-mem-run')
  has(textOf(latest), '开始 2026-12-02 18:00', '结束 2026-12-02 18:01', '触发：空闲', '状态：已完成', '检查 12 条',
    '精确重复 1 · 已过期 1 · 相似合并 2 · 模型压缩 6 · 长期未用 4 · 超出上限 5 · 到期删除 3', '重排领域与主题：领域 新增 1 · 合并 2 · 改名 0；主题 合并 5 · 改名 1', '输入 token：未命中缓存 240 · 命中缓存 10', '输出 token：回答 60 · 思考 5')
  has(textOf(failed), '触发：每日定时', '状态：失败', '检查 9 条', '错误：整理请求失败：timeout')
  await click(panel, '收起整理记录')
  assert.equal(byClass(panel, 'jzt-mem-run').length, 0)
})

test('立即整理：开始后按钮显示进行中，结束后显示插件记录的结果并刷新用量；正在运行时（409）也显示进行中', async t => {
  const { root, store, events } = open(t, { store: createStore([], { settings: SETTINGS }) })
  await settle()
  await showTab(root, '设置')
  const panel = () => section(root, '记忆整理')
  has(textOf(panel()), '还没有整理过')
  await click(panel(), '立即整理')
  assert.ok(store.calls.some(call => call[0] === 'consolidate'))
  assert.ok(events.notify.includes('已开始整理'))
  assert.equal(button(panel(), '整理中…').props.disabled, true)
  store.settings.usage = { today: parts(140, 6, 25, 3), month: parts(1300, 300, 170, 50) }
  store.finish({ checked: 3, archived: { exact: 2, expired: 0, similarity: 0, llm: 0 }, usage: { promptTokensNoCache: 100, promptTokensCached: 0, completionTokens: 20, reasoningTokens: 0 } })
  await until(() => textOf(panel()).includes('已完成'), '整理结束')
  has(textOf(panel()), '精确重复 2 · 已过期 0 · 相似合并 0 · 模型压缩 0')
  assert.equal(button(panel(), '立即整理').props.disabled, false)
  await until(() => textOf(byClass(section(root, '用量'), 'jzt-mem-stat-value')[0]).trim() === '174', '用量刷新')
  // Another trigger started a run meanwhile: the plugin answers 409.
  await store.api().consolidate()
  await click(panel(), '立即整理')
  assert.ok(events.notify.includes('记忆整理正在进行中'))
  assert.equal(button(panel(), '整理中…').props.disabled, true)
  store.finish({ status: 'skipped', error: '没有可用的模型路由' })
  await until(() => textOf(panel()).includes('已跳过'), '运行结束')
  has(textOf(panel()), '没有可用的模型路由')
})

test('辅助模型不可用时，记忆整理写明只做精确去重和过期归档，立即整理仍可用；配置辅助模型后说明消失', async t => {
  // As the plugin's status description: no route until the local configuration names a model.
  const status = settings => ({ consolidation: settings.provider && settings.model ? { canUseModel: true } : { canUseModel: false, reason: '没有可用的模型路由' } })
  const { root } = open(t, { store: createStore([], { settings: SETTINGS, status }) })
  await settle()
  await showTab(root, '设置')
  const panel = () => section(root, '记忆整理')
  has(textOf(panel()), '辅助模型不可用', '只做精确去重和过期归档', '相似合并与归入领域需要在下方“模型”里选择辅助模型')
  assert.equal(button(panel(), '立即整理').props.disabled, false)
  const form = () => section(root, '模型')
  await input(form(), '辅助模型提供方', 'aux-p')
  await input(form(), '辅助模型名称', 'aux-m')
  await click(form(), '保存配置')
  await until(() => !textOf(panel()).includes('辅助模型不可用'), '说明消失')
})

test('今天的辅助请求已达每日上限时，记忆整理写明只做精确去重和过期归档；能调用模型时不显示说明', async t => {
  const over = open(t, { store: createStore([], { settings: SETTINGS, status: { consolidation: { canUseModel: false, reason: '已达每日上限' } } }) })
  await settle()
  await showTab(over.root, '设置')
  has(textOf(section(over.root, '记忆整理')), '已达每日上限', '只做精确去重和过期归档', '相似合并与归入领域', '在下方“高级”里调高每日用量上限')
  const ready = open(t, { store: createStore([], { settings: SETTINGS }) })
  await settle()
  await showTab(ready.root, '设置')
  for (const text of ['辅助模型不可用', '只做精确去重']) assert.ok(!textOf(section(ready.root, '记忆整理')).includes(text), text)
})
const PREVIEW = { checked: 6, counts: { exact: 1, expired: 1, unused: 1, overflow: 0 }, modelSteps: PREVIEW_MODEL_STEPS, items: [
  { id: 'd2', reason: 'exact', targetId: 'd1', item: item({ id: 'd2', content: '日报只列变化。PV1' }), target: item({ id: 'd1', content: '日报只列变化 PV1' }) },
  { id: 'x3', reason: 'expired', targetId: null, item: item({ id: 'x3', content: '周五前交报销单 PV2', durability: 'temporary', expiresAt: '2026-12-01T15:59:59.000Z' }), target: null },
  { id: 'u4', reason: 'unused', targetId: null, item: item({ id: 'u4', content: '很久没读的约定 PV3' }), target: null },
] }

test('预览下一次：列出将被归档的条目、原因与合并去向，需调用模型的步骤标注出来；只读取，不开始整理', async t => {
  const { root, store } = open(t, { store: createStore([], { settings: SETTINGS, preview: PREVIEW }) })
  await settle()
  await showTab(root, '设置')
  const panel = () => section(root, '记忆整理')
  await click(panel(), '预览下一次')
  assert.ok(store.calls.some(call => call[0] === 'previewConsolidation'))
  assert.ok(!store.calls.some(call => call[0] === 'consolidate'), '预览不开始整理')
  const [result] = byClass(panel(), 'jzt-mem-preview')
  assert.ok(result, '显示预览结果')
  has(textOf(result), '检查 6 条', '不写入', '精确重复 1', '已过期 1', '长期未用 1', '超出上限 0')
  const rows = byClass(result, 'jzt-mem-preview-item')
  assert.equal(rows.length, 3)
  has(textOf(rows[0]), '精确重复', '日报只列变化。PV1', '合并到：日报只列变化 PV1')
  has(textOf(rows[1]), '已过期', '周五前交报销单 PV2')
  assert.ok(!textOf(rows[1]).includes('合并到'), '过期归档没有合并去向')
  has(textOf(rows[2]), '长期未用', '很久没读的约定 PV3')
  has(textOf(result), '相似合并：需调用模型，执行时确定', '归入领域：需调用模型，执行时确定')
})

test('预览下一次：没有要归档的条目时写明；整理正在进行（409）时提示稍后再预览；开始整理后收起旧的预览', async t => {
  const { root, store, events } = open(t, { store: createStore([], { settings: SETTINGS }) })
  await settle()
  await showTab(root, '设置')
  const panel = () => section(root, '记忆整理')
  await click(panel(), '预览下一次')
  has(textOf(byClass(panel(), 'jzt-mem-preview')[0]), '精确去重和过期归档没有要归档的条目', '需调用模型，执行时确定')
  await click(panel(), '立即整理')
  assert.equal(byClass(panel(), 'jzt-mem-preview').length, 0, '开始整理后旧的预览不再显示')
  assert.equal(button(panel(), '预览下一次').props.disabled, true, '整理进行中不能预览')
  store.finish({})
  await until(() => textOf(panel()).includes('已完成'), '整理结束')
  // Another trigger started a run meanwhile: the plugin answers 409.
  await store.api().consolidate()
  await click(panel(), '预览下一次')
  assert.ok(events.notify.includes('记忆整理正在进行中，结束后再预览'))
  assert.equal(byClass(panel(), 'jzt-mem-preview').length, 0)
})
