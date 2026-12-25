// Page tests for choosing the auxiliary requests' model (U5): opening the 配置 tab asks the plugin for the
// models it can offer (GET settings?models=1) and shows them grouped by provider; without a list the
// page falls back to the two text fields.
process.env.TZ = 'Asia/Shanghai'
import test from 'node:test'
import assert from 'node:assert/strict'
import { byLabel, click, findAll, input, settle, textOf } from './page-harness.mjs'
import { createStore } from './fake-api.mjs'
import { SETTINGS, expandConfig, has, open, section, showTab } from './views-fixture.mjs'

const MODELS = [
  { provider: 'alpha', name: 'Alpha 云', models: [{ id: 'a1', name: 'Alpha 一号' }, { id: 'a2', name: 'Alpha 二号' }] },
  { provider: 'beta', name: 'Beta 本地', models: [{ id: 'b1', name: 'Beta 小模型' }] },
]
const LABEL = '辅助请求使用的模型'
const withModels = (settings = {}) => createStore([], { settings: { ...SETTINGS, ...settings }, models: MODELS })
const card = root => section(root, '模型')
const picker = root => byLabel(card(root), LABEL)
const options = node => findAll(node, child => child.tag === 'option')
const optionText = node => textOf(node).trim()
const chosen = root => optionText(options(picker(root)).find(option => option.props.value === picker(root).props.value))
async function choose(root, text) {
  const option = options(picker(root)).find(found => optionText(found) === text)
  assert.ok(option, `找不到选项：${text}`)
  await input(card(root), LABEL, option.props.value)
}
const saved = store => store.calls.filter(call => call[0] === 'saveSettings').at(-1)?.[1]
const modelReads = store => store.calls.filter(call => call[0] === 'settings' && call[1]?.models).length

test('打开配置标签时才读取可用模型；下拉框第一项是“跟随会话模型”，其余按提供方分组', async t => {
  const { root, store } = open(t, { store: withModels() })
  await settle()
  assert.equal(modelReads(store), 0, '在记忆标签时不读取')
  await showTab(root, '配置')
  assert.equal(modelReads(store), 1)
  has(textOf(card(root)), LABEL, '留空则跟随当前会话的模型')
  assert.equal(picker(root).tag, 'select')
  assert.equal(optionText(options(picker(root))[0]), '跟随会话模型')
  assert.deepEqual(findAll(picker(root), node => node.tag === 'optgroup').map(group => [group.props.label, options(group).map(optionText)]),
    [['Alpha 云', ['Alpha 一号', 'Alpha 二号']], ['Beta 本地', ['Beta 小模型']]])
  assert.equal(chosen(root), '跟随会话模型')
  for (const label of ['辅助模型提供方', '辅助模型名称']) assert.equal(byLabel(card(root), label), undefined, label)
})

test('选择模型后保存提交对应的 provider 和 model；改回“跟随会话模型”提交两个 null', async t => {
  const { root, store } = open(t, { store: withModels() })
  await settle()
  await showTab(root, '配置')
  await choose(root, 'Alpha 二号')
  await click(card(root), '保存配置')
  assert.deepEqual(saved(store), { provider: 'alpha', model: 'a2' })
  assert.equal(chosen(root), 'Alpha 二号')
  await choose(root, 'Beta 小模型')
  await click(card(root), '保存配置')
  assert.deepEqual(saved(store), { provider: 'beta', model: 'b1' })
  await choose(root, '跟随会话模型')
  await click(card(root), '保存配置')
  assert.deepEqual(saved(store), { provider: null, model: null })
  assert.deepEqual([store.settings.provider, store.settings.model], [null, null])
})

test('已保存的模型不在列表里时，下拉框保留并显示为“提供方 / 模型（当前不可用）”，保存其他项不会改掉它', async t => {
  const { root, store } = open(t, { store: withModels({ provider: 'gone', model: 'old-1' }) })
  await settle()
  await showTab(root, '配置')
  assert.equal(chosen(root), 'gone / old-1（当前不可用）')
  await expandConfig(root)
  await input(section(root, '高级'), '每日用量上限', '9000')
  await click(section(root, '高级'), '保存配置')
  assert.deepEqual(saved(store), { dailyLimit: 9000 })
  assert.deepEqual([store.settings.provider, store.settings.model], ['gone', 'old-1'])
  assert.equal(chosen(root), 'gone / old-1（当前不可用）')
})

test('列表里有已保存的模型时直接选中它，不另加“当前不可用”的项', async t => {
  const { root } = open(t, { store: withModels({ provider: 'beta', model: 'b1' }) })
  await settle()
  await showTab(root, '配置')
  assert.equal(chosen(root), 'Beta 小模型')
  assert.ok(!options(picker(root)).some(option => optionText(option).includes('当前不可用')))
})

test('拿不到模型列表（读取失败或列表为空）时退回两个文本框，照常可以保存', async t => {
  for (const setup of [store => { store.modelsError = '记忆插件内部错误，详情见 Host 日志。' }, store => { store.models = [] }]) {
    const store = withModels({ provider: 'alpha', model: 'a1' })
    setup(store)
    const { root, events } = open(t, { store })
    await settle()
    await showTab(root, '配置')
    assert.equal(picker(root), undefined)
    assert.deepEqual(['辅助模型提供方', '辅助模型名称'].map(label => byLabel(card(root), label).props.value), ['alpha', 'a1'])
    await input(card(root), '辅助模型名称', 'a9')
    await click(card(root), '保存配置')
    assert.deepEqual(saved(store), { provider: 'alpha', model: 'a9' })
    assert.ok(!events.notify.some(message => message.includes('内部错误')))
  }
})
