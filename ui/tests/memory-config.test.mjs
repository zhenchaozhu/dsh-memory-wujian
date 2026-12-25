// Page tests for the settings page's local configuration (ticket 11), the unavailable plugin and
// the write gate, against a mocked internal API. The consolidation window fields follow the ticket 09
// contract; the mocked API answers in that shape.
process.env.TZ = 'Asia/Shanghai'
import test from 'node:test'
import assert from 'node:assert/strict'
import { byClass, byLabel, button, click, findAll, input, press, settle, textOf } from './page-harness.mjs'
import { createStore } from './fake-api.mjs'
import { SETTINGS, expandConfig, has, open, section, showTab, tab, view } from './views-fixture.mjs'

const saves = store => store.calls.filter(call => call[0] === 'saveSettings').map(call => call[1])

test('本机配置显示已保存的值；每张卡片的保存只提交本卡片改动的项，之后显示插件返回的值', async t => {
  const { root, store, events } = open(t)
  await settle()
  await expandConfig(root)
  const advanced = () => section(root, '高级'), model = () => section(root, '模型')
  assert.deepEqual(['辅助模型提供方', '辅助模型名称'].map(label => byLabel(model(), label).props.value), ['', ''])
  assert.deepEqual(['每日用量上限', '空闲时间（秒）', '整理开始时间', '整理结束时间'].map(label => byLabel(advanced(), label).props.value),
    ['100000', '120', '18:00', '09:00'])
  assert.equal(byLabel(advanced(), '周末全天整理').props['aria-checked'], 'true')
  await input(model(), '辅助模型提供方', 'aux-p')
  await input(model(), '辅助模型名称', 'aux-m')
  await input(advanced(), '每日用量上限', '50000')
  await input(advanced(), '空闲时间（秒）', '300')
  await input(advanced(), '整理开始时间', '20:00')
  await press(byLabel(advanced(), '周末全天整理'))
  await click(model(), '保存配置')
  assert.deepEqual(saves(store), [{ provider: 'aux-p', model: 'aux-m' }])
  assert.equal(byLabel(advanced(), '每日用量上限').props.value, '50000', '另一张卡片的输入保留')
  await click(advanced(), '保存配置')
  assert.deepEqual(saves(store).at(-1), { dailyLimit: 50000, idleMs: 300000, consolidationWindow: { start: '20:00', end: '09:00', weekends: false } })
  assert.ok(events.notify.includes('配置已保存'))
  assert.deepEqual(['辅助模型提供方', '辅助模型名称'].map(label => byLabel(model(), label).props.value), ['aux-p', 'aux-m'])
  assert.deepEqual(['每日用量上限', '空闲时间（秒）', '整理开始时间'].map(label => byLabel(advanced(), label).props.value), ['50000', '300', '20:00'])
  assert.equal(byLabel(advanced(), '周末全天整理').props['aria-checked'], 'false')
  // Saving again with nothing changed sends nothing new.
  await input(advanced(), '每日用量上限', '60000')
  await click(advanced(), '保存配置')
  assert.deepEqual(saves(store).at(-1), { dailyLimit: 60000 })
})

test('记忆整理卡片：自动整理开关与每日时间显示已保存的值，保存只提交改动的项并计入写入状态，之后显示插件返回的值；拒绝时显示插件的原因', async t => {
  const { root, store, writes, events } = open(t)
  await settle()
  await showTab(root, '配置')
  const card = () => section(root, '记忆整理')
  assert.equal(byLabel(card(), '自动整理').props['aria-checked'], 'true')
  assert.equal(byLabel(card(), '每日时间').props.value, '03:00')
  assert.equal(byLabel(card(), '每日时间').props.type, 'time')
  assert.equal(button(card(), '保存配置').props.disabled, true, '没有改动时不能保存')
  await press(byLabel(card(), '自动整理'))
  await input(card(), '每日时间', '04:30')
  assert.equal(byLabel(card(), '自动整理').props['aria-checked'], 'false')
  store.hold = true
  await click(card(), '保存配置')
  assert.equal(writes.pending(), true, '插件确认前报告有未完成的写入')
  store.hold = false
  store.release()
  await writes.settled()
  await settle()
  assert.deepEqual(saves(store), [{ autoConsolidation: false, consolidationTime: '04:30' }])
  assert.deepEqual([store.settings.autoConsolidation, store.settings.consolidationTime], [false, '04:30'])
  assert.ok(events.notify.includes('配置已保存'))
  assert.equal(byLabel(card(), '自动整理').props['aria-checked'], 'false')
  assert.equal(byLabel(card(), '每日时间').props.value, '04:30')
  assert.equal(button(card(), '保存配置').props.disabled, true)
  has(textOf(card()), '关闭后只在点“立即整理”时整理')
  await press(byLabel(card(), '自动整理'))
  await click(card(), '保存配置')
  assert.deepEqual(saves(store).at(-1), { autoConsolidation: true })
  await input(card(), '每日时间', '')
  await click(card(), '保存配置')
  assert.deepEqual(saves(store).at(-1), { consolidationTime: '' })
  assert.equal(textOf(findAll(card(), node => node.props.role === 'alert')[0]), '每日时间格式应为 HH:mm。')
  assert.equal(store.settings.consolidationTime, '04:30')
})

test('插件还没有自动整理开关与每日时间时，记忆整理卡片不显示这两项', async t => {
  const { autoConsolidation, consolidationTime, ...older } = SETTINGS
  const { root } = open(t, { store: createStore([], { settings: older }) })
  await settle()
  await showTab(root, '配置')
  const card = section(root, '记忆整理')
  for (const label of ['自动整理', '每日时间']) assert.equal(byLabel(card, label), undefined, label)
  assert.ok(button(card, '立即整理'))
})

test('只填 provider 或只填 model 时，保存被插件拒绝，显示插件返回的错误，已保存的值不变', async t => {
  const { root, store } = open(t)
  await settle()
  await showTab(root, '配置')
  const form = () => section(root, '模型')
  await input(form(), '辅助模型提供方', 'aux-p')
  await click(form(), '保存配置')
  assert.deepEqual(store.calls.find(call => call[0] === 'saveSettings')[1], { provider: 'aux-p', model: null })
  const alert = findAll(form(), node => node.props.role === 'alert')[0]
  assert.equal(textOf(alert), '辅助模型的提供方和名称要同时填写或同时清空。')
  assert.deepEqual([store.settings.provider, store.settings.model], [null, null])
  await input(form(), '辅助模型提供方', '')
  await input(form(), '辅助模型名称', 'aux-m')
  await click(form(), '保存配置')
  assert.deepEqual(store.calls.filter(call => call[0] === 'saveSettings').at(-1)[1], { provider: null, model: 'aux-m' })
  assert.ok(findAll(form(), node => node.props.role === 'alert').length)
})

test('插件还没有整理时段字段时（09 号票之前），本机配置只显示已有的项', async t => {
  const { consolidationWindow, ...older } = SETTINGS
  const { root } = open(t, { store: createStore([], { settings: older }) })
  await settle()
  await expandConfig(root)
  const form = section(root, '高级')
  assert.ok(byLabel(form, '每日用量上限'))
  assert.equal(byLabel(form, '整理开始时间'), undefined)
  const model = section(root, '模型')
  assert.ok(byLabel(model, '辅助模型提供方'))
})

test('插件不可用（如迁移失败）时，各视图与区块显示“记忆插件不可用”及原因', async t => {
  for (const label of ['待确认', '已归档']) {
    const { root, store } = open(t)
    await settle()
    store.unavailable = '记忆不可用：迁移失败：memory/entries.json 不是合法 JSON'
    await press(tab(root, label))
    has(textOf(root), '记忆插件不可用', '迁移失败：memory/entries.json 不是合法 JSON')
    assert.equal(byClass(root, 'jzt-mem-card').length, 0, label)
  }
  const store = createStore([], { settings: SETTINGS })
  store.unavailable = '记忆不可用：迁移失败'
  const { root } = open(t, { store })
  await settle()
  has(textOf(root), '记忆插件不可用')
  for (const label of ['立即整理', '保存配置']) assert.equal(findAll(root, node => node.tag === 'button' && textOf(node).trim() === label).length, 0)
  assert.equal(findAll(root, node => node.props.role === 'tab').length, 0)
})

test('处理待确认、恢复、保存配置和立即整理都计入写入状态，确认前报告有未完成的写入', async t => {
  const { root, store, writes } = open(t)
  await settle()
  const actions = [
    async () => { await view(root, '待确认'); await press(button(byClass(root, 'jzt-mem-pair')[0], '保留原记忆')) },
    async () => { await view(root, '已归档'); await press(button(byClass(root, 'jzt-mem-archived')[0], '恢复')) },
    async () => { await expandConfig(root); await input(section(root, '高级'), '每日用量上限', '7000'); await click(section(root, '高级'), '保存配置') },
    async () => click(section(root, '记忆整理'), '立即整理'),
  ]
  for (const [index, act] of actions.entries()) {
    store.hold = true
    await act()
    assert.equal(writes.pending(), true, `第 ${index + 1} 项写入未确认`)
    const waiting = writes.settled()
    store.hold = false
    store.release()
    await waiting
    await settle()
    assert.equal(writes.pending(), false, `第 ${index + 1} 项写入已确认`)
  }
  assert.deepEqual(store.calls.filter(call => ['resolvePending', 'restore', 'saveSettings', 'consolidate'].includes(call[0])).map(call => call[0]),
    ['resolvePending', 'restore', 'saveSettings', 'consolidate'])
})

test('保存还没确认时继续改同一项：确认后保留新输入，只把仍等于提交值的项改回显示已保存的值', async t => {
  const { root, store } = open(t)
  await settle()
  await expandConfig(root)
  const form = () => section(root, '高级')
  await input(form(), '每日用量上限', '7000')
  await input(form(), '空闲时间（秒）', '300')
  store.hold = true
  await click(form(), '保存配置')
  await input(form(), '每日用量上限', '8000')
  store.hold = false
  store.release()
  await settle()
  assert.deepEqual([store.settings.dailyLimit, store.settings.idleMs], [7000, 300000])
  assert.deepEqual(['每日用量上限', '空闲时间（秒）'].map(label => byLabel(form(), label).props.value), ['8000', '300'])
  assert.equal(button(form(), '保存配置').props.disabled, false, '还有没保存的输入')
  await click(form(), '保存配置')
  assert.deepEqual(store.calls.filter(call => call[0] === 'saveSettings').at(-1)[1], { dailyLimit: 8000 })
  assert.equal(button(form(), '保存配置').props.disabled, true)
})
