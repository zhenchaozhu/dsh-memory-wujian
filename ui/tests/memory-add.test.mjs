// Page tests for the 添加记忆 card at the bottom of the 记忆 tab: a text box and a button, the
// scope and lifetime once the box has focus, the core-preference hint, and saving through the
// plugin's write with the write state tracked.
process.env.TZ = 'Asia/Shanghai'
import test from 'node:test'
import assert from 'node:assert/strict'
import { byClass, byLabel, button, click, findAll, input, settle, textOf } from './page-harness.mjs'
import { createStore, item } from './fake-api.mjs'
import { SETTINGS, has, memoryRow, open, section, view } from './views-fixture.mjs'

const BOX = '要记住的内容'
const HINT = '将成为核心偏好，每次对话都会带入'
const card = root => section(root, '添加记忆')
const isCard = node => String(node.props.class ?? '').split(/\s+/).includes('jzt-mem-card')
const cards = root => findAll(root, isCard).map(node => textOf(findAll(node, child => child.tag === 'h3')[0]).trim())
async function focusBox(root) { byLabel(card(root), BOX).props.onFocus({}); await settle() }
const fresh = () => createStore([item({ id: 'e1', content: '回复先给结论 E1' })], { settings: SETTINGS })

test('记忆标签从上到下是搜索记忆、记忆列表、添加记忆；没有“清空全部”', async t => {
  const { root } = open(t)
  await settle()
  assert.deepEqual(cards(root), ['搜索记忆', '记忆列表', '添加记忆'])
  assert.equal(findAll(section(root, '记忆列表'), node => node.tag === 'button' && textOf(node).trim() === '添加记忆').length, 0, '列表里不再有添加按钮')
  assert.ok(!textOf(root).includes('清空'))
})

test('默认只显示输入框和“添加记忆”按钮；输入框获得焦点后展开适用范围和有效期，不显示内部记忆类型', async t => {
  const { root } = open(t, { store: fresh() })
  await settle()
  assert.equal(byLabel(card(root), BOX).tag, 'textarea')
  assert.ok(button(card(root), '添加记忆'))
  for (const label of ['记忆类型', '适用范围', '有效期']) assert.equal(byLabel(card(root), label), undefined, label)
  assert.ok(!textOf(card(root)).includes(HINT))
  await focusBox(root)
  assert.equal(byLabel(card(root), '记忆类型'), undefined)
  assert.deepEqual(['适用范围', '有效期'].map(label => byLabel(card(root), label).props.value), ['all', 'permanent'])
  assert.equal(byLabel(card(root), '到期日'), undefined)
})

test('默认长期账号级记忆提示“将成为核心偏好”，工作区或临时记忆不提示；临时必须填到期日', async t => {
  const { root } = open(t, { store: fresh() })
  await settle()
  await focusBox(root)
  const hinted = () => textOf(card(root)).includes(HINT)
  assert.equal(hinted(), true, '长期账号级记忆')
  await input(card(root), '适用范围', 'workspace')
  assert.equal(hinted(), false, '某个工作区')
  assert.ok(byLabel(card(root), '工作区路径'))
  await input(card(root), '适用范围', 'all')
  await input(card(root), BOX, '本周五前交发票 E2')
  await input(card(root), '有效期', 'temporary')
  assert.equal(hinted(), false, '临时')
  assert.ok(byLabel(card(root), '到期日'))
  assert.equal(button(card(root), '添加记忆').props.disabled, true, '临时没有到期日不能保存')
  await input(card(root), '到期日', '2099-03-01')
  assert.equal(button(card(root), '添加记忆').props.disabled, false)
})

test('添加账号级永久记忆时提交核心偏好标记', async t => {
  const { root, store } = open(t, { store: fresh() })
  await settle()
  await focusBox(root)
  await input(card(root), BOX, '回复先给结论 AC')
  await click(card(root), '添加记忆')
  assert.equal(store.calls.find(call => call[0] === 'create')[1].isCore, true)
})

test('添加：只在插件确认后显示新条目，写入未确认时报告有未完成的写入；之后输入框清空并收起', async t => {
  const { root, store, writes, events } = open(t, { store: fresh() })
  await settle()
  await focusBox(root)
  assert.equal(button(card(root), '添加记忆').props.disabled, true, '没有内容不能保存')
  await input(card(root), BOX, '称呼我老周 UA')
  await input(card(root), '有效期', 'temporary')
  await input(card(root), '到期日', '2099-03-01')
  store.hold = true
  await click(card(root), '添加记忆')
  assert.equal(memoryRow(root, 'UA'), undefined, '确认前不显示')
  assert.equal(writes.pending(), true)
  store.hold = false
  store.release()
  await writes.settled()
  await settle()
  assert.deepEqual(store.calls.find(call => call[0] === 'create')[1],
    { content: '称呼我老周 UA', durability: 'temporary', expiresAt: new Date('2099-03-01T23:59:59').toISOString(), workspace: null, isCore: false })
  has(textOf(memoryRow(root, 'UA')), '临时 · 2099-03-01 到期', '整理时不会改写')
  assert.ok(events.notify.includes('记忆已保存'))
  assert.equal(byLabel(card(root), BOX).props.value, '')
  assert.equal(byLabel(card(root), '记忆类型'), undefined, '保存后收起')
})

test('添加到某个工作区：填写工作区路径后提交；在待确认视图里添加后切回记忆显示新条目', async t => {
  const { root, store } = open(t)
  await settle()
  await view(root, '待确认')
  await focusBox(root)
  await input(card(root), BOX, '这个项目用 pnpm UW')
  await input(card(root), '适用范围', 'workspace')
  assert.equal(button(card(root), '添加记忆').props.disabled, true, '没有路径不能保存')
  await input(card(root), '工作区路径', '/w1')
  await click(card(root), '添加记忆')
  assert.deepEqual(store.calls.find(call => call[0] === 'create')[1], { content: '这个项目用 pnpm UW', durability: 'permanent', expiresAt: null, workspace: '/w1', isCore: false })
  has(textOf(memoryRow(root, 'UW')), '/w1')
})

test('插件拒绝添加（如内容在“不要记住”名单中）时提示插件的原因，输入保留；503 时整页显示不可用', async t => {
  const store = fresh()
  store.createError = { status: 409, message: '这条内容在“不要记住”名单中，不会保存。' }
  const { root, events } = open(t, { store })
  await settle()
  await focusBox(root)
  await input(card(root), BOX, '旧部门 UB')
  await click(card(root), '添加记忆')
  assert.ok(events.notify.includes('这条内容在“不要记住”名单中，不会保存。'), JSON.stringify(events.notify))
  assert.equal(byLabel(card(root), BOX).props.value, '旧部门 UB')
  assert.equal(memoryRow(root, 'UB'), undefined)
  store.createError = { status: 503, message: '记忆不可用：迁移失败' }
  await click(card(root), '添加记忆')
  has(textOf(root), '记忆插件不可用', '迁移失败')
  assert.equal(byClass(root, 'jzt-mem-card').length, 0)
})
