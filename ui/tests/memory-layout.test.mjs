// Page tests for the settings page's layout: the 记忆 and 配置 tabs and the order of their cards.
process.env.TZ = 'Asia/Shanghai'
import test from 'node:test'
import assert from 'node:assert/strict'
import { byClass, byLabel, click, findAll, input, press, settle, textOf } from './page-harness.mjs'
import { createStore } from './fake-api.mjs'
import { SETTINGS, alerts, expandConfig, fold, has, memoryRow, open, pageTab, parts, section, showTab } from './views-fixture.mjs'

const isCard = node => String(node.props.class ?? '').split(/\s+/).includes('jzt-mem-card')
/** The cards shown, in document order, each by its title. */
const cards = root => findAll(root, isCard).map(node => textOf(findAll(node, child => child.tag === 'h3')[0]).trim())
const summary = card => textOf(byClass(card, 'jzt-mem-summary')[0] ?? { tag: '#comment' }).trim()

test('页面分“记忆”和“配置”两个标签，默认显示记忆；配置标签从上到下是基本、记忆整理、模型、用量、高级', async t => {
  const { root } = open(t)
  await settle()
  assert.deepEqual(findAll(byLabel(root, '长期记忆页面'), node => node.props.role === 'tab').map(node => textOf(node).trim()), ['记忆', '配置'])
  assert.equal(pageTab(root, '记忆').props['aria-selected'], 'true')
  assert.ok(memoryRow(root, 'PA'))
  for (const title of ['基本', '记忆整理', '模型', '用量', '高级']) assert.ok(!cards(root).includes(title), `记忆标签里不该有：${title}`)
  assert.equal(byLabel(root, '使用长期记忆'), undefined)
  await showTab(root, '配置')
  assert.deepEqual(cards(root), ['基本', '记忆整理', '模型', '用量', '高级'])
  assert.equal(memoryRow(root, 'PA'), undefined)
  await showTab(root, '记忆')
  assert.ok(memoryRow(root, 'PA'))
})

test('切换标签不丢失设置里还没保存的输入', async t => {
  const { root } = open(t)
  await settle()
  await expandConfig(root)
  await input(section(root, '高级'), '每日用量上限', '7000')
  await showTab(root, '记忆')
  await showTab(root, '配置')
  assert.equal(fold(section(root, '高级')).props['aria-expanded'], 'true')
  assert.equal(byLabel(section(root, '高级'), '每日用量上限').props.value, '7000')
})

test('基本：总开关与记忆方式', async t => {
  const { root, store } = open(t)
  await settle()
  await showTab(root, '配置')
  const card = () => section(root, '基本')
  assert.equal(byLabel(card(), '使用长期记忆').props['aria-checked'], 'true')
  assert.deepEqual(findAll(byLabel(card(), '记忆方式'), node => node.tag === 'option').map(textOf), ['自动记住', '仅在我要求时记住'])
  await press(byLabel(card(), '使用长期记忆'))
  assert.equal(store.settings.enabled, false)
  assert.equal(byLabel(card(), '使用长期记忆').props['aria-checked'], 'false')
})

test('记忆整理：标题右侧一行小字显示上次整理的时间和结果，卡片里有“立即整理”和整理记录入口', async t => {
  const { root } = open(t)
  await settle()
  await showTab(root, '配置')
  const card = section(root, '记忆整理')
  const head = byClass(card, 'jzt-mem-card-head')[0]
  assert.ok(head, '卡片标题行')
  has(textOf(head), '记忆整理', '上次整理：2026-12-02 18:00 · 已完成')
  has(textOf(card), '立即整理', '整理记录')
})

const meter = card => findAll(card, node => node.props.role === 'progressbar')[0]
const warned = node => String(node.props.class ?? '').split(/\s+/).includes('jzt-mem-meter-warn')
const stat = (card, label) => byClass(card, 'jzt-mem-stat').find(node => textOf(byClass(node, 'jzt-mem-stat-label')[0]).trim() === label)
const statValue = node => textOf(byClass(node, 'jzt-mem-stat-value')[0]).trim()

test('用量：今天和本月两个数字卡片，数字取插件返回的合计；今天的卡片带每日上限和进度条，四项分项直接可见', async t => {
  const { root } = open(t)
  await settle()
  await showTab(root, '配置')
  const card = section(root, '用量')
  assert.equal(fold(card), undefined, '用量不再收起')
  const today = stat(card, '今天'), month = stat(card, '本月')
  assert.ok(today && month)
  assert.equal(statValue(today), '54')
  assert.equal(statValue(month), '1700')
  has(textOf(today), '上限 100000 token', '未命中缓存的输入 40', '命中缓存的输入 6', '输出 5', '思考 3')
  has(textOf(month), '未命中缓存的输入 1200', '命中缓存的输入 300', '输出 150', '思考 50')
  assert.deepEqual(['aria-valuenow', 'aria-valuemax'].map(name => String(meter(today).props[name])), ['54', '100000'])
  assert.equal(warned(meter(today)), false)
  const reported = open(t, { store: createStore([], { settings: { ...SETTINGS, usage: { today: { ...parts(1, 2, 3, 4), total: 77 }, month: parts(1, 2, 3, 4) } } }) })
  await settle()
  await showTab(reported.root, '配置')
  assert.equal(statValue(stat(section(reported.root, '用量'), '今天')), '77')
})

test('今天的用量超过每日上限的 80% 时，今天的卡片和进度条显示为警示状态，80% 及以下不警示', async t => {
  const usage = total => ({ today: parts(total, 0, 0, 0), month: parts(total, 0, 0, 0) })
  const over = open(t, { store: createStore([], { settings: { ...SETTINGS, dailyLimit: 1000, usage: usage(801) } }) })
  const edge = open(t, { store: createStore([], { settings: { ...SETTINGS, dailyLimit: 1000, usage: usage(800) } }) })
  await settle()
  await showTab(over.root, '配置'); await showTab(edge.root, '配置')
  const today = page => stat(section(page.root, '用量'), '今天')
  assert.equal(warned(meter(today(over))), true)
  assert.ok(String(today(over).props.class).includes('jzt-mem-stat-warn'))
  assert.equal(warned(meter(today(edge))), false)
  assert.ok(!String(today(edge).props.class).includes('jzt-mem-stat-warn'))
})

test('模型：只有辅助模型可选；没有向量检索的折叠行、开关、端点、凭据和索引进度（ADR-0005）', async t => {
  const store = createStore([], { settings: SETTINGS, models: [{ provider: 'alpha', name: 'Alpha 云', models: [{ id: 'a1', name: 'Alpha 一号' }] }] })
  const { root } = open(t, { store })
  await settle()
  await showTab(root, '配置')
  const card = section(root, '模型')
  assert.ok(byLabel(card, '辅助请求使用的模型'))
  assert.equal(findAll(card, node => node.tag === 'button' && 'aria-expanded' in node.props).length, 0, '模型卡片不该有折叠行')
  for (const label of ['向量检索', '向量端点地址', '向量模型', '向量凭据']) assert.equal(byLabel(card, label), undefined, label)
  assert.ok(!/向量|嵌入|凭据/.test(textOf(card)), textOf(card))
})

test('高级：默认收起，摘要写“更多配置”；展开后可编辑每日用量上限、空闲时间和整理时段', async t => {
  const { root, store } = open(t)
  await settle()
  await showTab(root, '配置')
  const card = () => section(root, '高级')
  assert.equal(fold(card()).props['aria-expanded'], 'false')
  assert.equal(summary(card()), '更多配置')
  for (const label of ['每日用量上限', '空闲时间（秒）', '整理开始时间']) assert.equal(byLabel(card(), label), undefined, label)
  await press(fold(card()))
  await input(card(), '每日用量上限', '50000')
  await click(card(), '保存配置')
  assert.deepEqual(store.calls.find(call => call[0] === 'saveSettings')[1], { dailyLimit: 50000 })
  await press(fold(card()))
  assert.equal(fold(card()).props['aria-expanded'], 'false')
  await press(fold(card()))
  assert.equal(byLabel(card(), '每日用量上限').props.value, '50000')
})

test('高级有未保存的修改或保存被拒绝时，点标题不会收起，输入保留', async t => {
  const { root } = open(t)
  await settle()
  await expandConfig(root)
  const card = () => section(root, '高级')
  await input(card(), '每日用量上限', '7000')
  await press(fold(card()))
  assert.equal(fold(card()).props['aria-expanded'], 'true', '有未保存的修改')
  assert.equal(byLabel(card(), '每日用量上限').props.value, '7000')
  await input(card(), '每日用量上限', '-1')
  await click(card(), '保存配置')
  assert.equal(alerts(card()).length, 1)
  await press(fold(card()))
  assert.equal(fold(card()).props['aria-expanded'], 'true', '有校验错误')
  await input(card(), '每日用量上限', '100000')
  await click(card(), '保存配置')
  assert.equal(alerts(card()).length, 0)
  await press(fold(card()))
  assert.equal(fold(card()).props['aria-expanded'], 'false')
})
