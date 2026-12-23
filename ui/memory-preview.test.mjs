import test from 'node:test'
import assert from 'node:assert/strict'
import { byClass, byLabel, button, click, findAll, input, press, settle, textOf } from './page-harness.mjs'
import { createStore, item } from './fake-api.mjs'
import { SETTINGS, alerts, has, open, section } from './views-fixture.mjs'

const NOTE = '预览不会影响记忆的使用统计'
const ITEMS = [item({ id: 'c1', content: '称呼我小周 C1', type: 'user' }), item({ id: 'r1', content: '日报只列变化 R1', type: 'reference' }),
  item({ id: 'w1', content: '日报发项目群 W1', type: 'project', workspace: '/wa' }), item({ id: 'w2', content: '日报写英文 W2', type: 'project', workspace: '/wb' })]
const entry = root => button(byClass(root, 'jzt-mem-header')[0], '预览记忆')
const preview = root => section(root, '新对话中，AI 能看到什么？')
const group = (root, title) => byClass(root, 'jzt-mem-preview-group').find(node => textOf(findAll(node, child => child.tag === 'h4')[0] ?? { tag: '#comment' }).startsWith(title))
const rows = node => findAll(node, child => child.tag === 'li').map(child => textOf(child).trim())
const shown = root => textOf(byClass(root, 'jzt-mem-preview-text')[0] ?? { tag: '#comment' })

async function opened(t, store = createStore(ITEMS, { settings: SETTINGS, coreIds: ['c1'] })) {
  const page = open(t, { store })
  await settle()
  assert.doesNotMatch(textOf(section(page.root, '搜索记忆')), /预览/)
  assert.ok(!store.calls.some(call => call[0] === 'preview'))
  assert.equal(entry(page.root).props['aria-expanded'], 'false')
  await press(entry(page.root))
  assert.equal(entry(page.root).props['aria-expanded'], 'true')
  return page
}

test('页头展开预览记忆，默认仅显示账号记忆，可选择工作区，收起后不影响搜索', async t => {
  const { root, store } = await opened(t)
  const card = preview(root)
  assert.equal(byLabel(card, '预览的对话'), undefined, '注入的内容不再随一句对话变化')
  const options = findAll(byLabel(card, '预览的工作区'), node => node.tag === 'option').map(node => node.props.value)
  assert.deepEqual(options, ['', '/wa', '/wb'], '不指定工作区，加上记忆绑定过的工作区')
  assert.deepEqual(store.calls.filter(call => call[0] === 'preview'), [['preview', '']])
  has(textOf(card), '仅账号记忆', NOTE)
  await press(entry(root))
  assert.equal(byLabel(root, '预览的工作区'), undefined)
  assert.ok(byLabel(root, '搜索记忆'))
})

test('切换工作区后自动更新两类记忆，按范围显示条数，提示词原文默认折叠', async t => {
  const { root, store, writes } = await opened(t)
  const card = preview(root)
  const direct = () => group(root, '直接带入的记忆')
  const lookup = () => group(root, '可按需查阅的记忆')
  assert.deepEqual(rows(direct()), ['称呼我小周 C1'])
  has(textOf(lookup()), '账号记忆', '新记忆', '1 条')
  assert.doesNotMatch(textOf(lookup()), /工作区记忆/)
  await input(card, '预览的工作区', '/wa')
  assert.deepEqual(store.calls.filter(call => call[0] === 'preview'), [['preview', ''], ['preview', '/wa']])
  has(textOf(lookup()), '2 条', '工作区记忆', '账号记忆')
  assert.deepEqual(rows(lookup()), ['新记忆1 条', '新记忆1 条'])
  assert.doesNotMatch(textOf(card), /R1|W1|W2/)
  const details = findAll(card, node => node.tag === 'details')[0]
  assert.ok(details && !details.props.open)
  has(textOf(details), '查看记忆提示词原文')
  has(shown(root), '# 长期记忆', '新记忆')
  assert.equal(writes.pending(), false, '预览不是写入')
  assert.ok(store.calls.every(call => !['update', 'create', 'forget'].includes(call[0])))
})

test('总开关关闭时显示原因，不显示分组和原文', async t => {
  const { root } = await opened(t, createStore(ITEMS, { settings: { ...SETTINGS, enabled: false } }))
  has(textOf(preview(root)), '长期记忆已关闭')
  assert.equal(byClass(root, 'jzt-mem-preview-group').length, 0)
  assert.equal(shown(root), '')
})

test('预览失败时在卡片里提示，清空旧结果，可以重试且不影响搜索', async t => {
  const { root, store } = await opened(t)
  const card = preview(root)
  store.previewError = '记忆插件内部错误'
  await input(card, '预览的工作区', '/wa')
  assert.equal(shown(root), '')
  assert.ok(alerts(card).some(node => textOf(node).includes('预览失败：记忆插件内部错误')), textOf(card))
  assert.ok(byLabel(root, '搜索记忆'))
  store.previewError = null
  await click(card, '重试')
  assert.equal(alerts(card).length, 0)
  has(shown(root), '# 长期记忆')
})

test('没有可用记忆时显示空状态，不展示空白提示词', async t => {
  const { root } = await opened(t, createStore([], { settings: SETTINGS }))
  has(textOf(preview(root)), '暂无可用记忆')
  assert.equal(findAll(preview(root), node => node.tag === 'details').length, 0)
})
