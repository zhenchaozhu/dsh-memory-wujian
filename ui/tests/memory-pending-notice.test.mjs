// Page tests for the 待确认 reminder (U4): the count on the 待确认 view, read once from
// GET /product/memory/pending when the page loads.
process.env.TZ = 'Asia/Shanghai'
import test from 'node:test'
import assert from 'node:assert/strict'
import { byClass, button, findAll, mountPage, press, settle, textOf } from './page-harness.mjs'
import { createStore } from './fake-api.mjs'
import { createWrites } from '../writes.js'
import { ORIGINAL, PENDING, SETTINGS, has, memoryRow, open } from './views-fixture.mjs'

const two = () => createStore([ORIGINAL], { settings: SETTINGS,
  pending: [{ pending: PENDING, originalId: 'p1' }, { pending: { ...PENDING, id: 'q2', content: '汇报用图表 PC' }, originalId: 'p1' }] })
const pendingTab = root => findAll(root, node => node.props.role === 'tab' && textOf(node).trim().startsWith('待确认'))[0]
const count = root => byClass(pendingTab(root), 'jzt-mem-count').map(node => textOf(node).trim())
const notice = root => byClass(root, 'jzt-mem-notice').map(node => textOf(node).trim())

test('有待确认的条目时，条数只显示在“待确认”上，不再另有一条提示；点它切到待确认', async t => {
  const { root } = open(t, { store: two() })
  await settle()
  assert.deepEqual(count(root), ['2'])
  assert.deepEqual(notice(root), [])
  assert.ok(!textOf(root).includes('需要你确认'))
  await press(pendingTab(root))
  assert.equal(pendingTab(root).props['aria-selected'], 'true')
  assert.equal(byClass(root, 'jzt-mem-pair').length, 2)
})

const warned = root => byClass(pendingTab(root), 'jzt-mem-count-warn').length > 0

test('在待确认里处理一条后，条数随之更新；处理完后显示 0，不再警示', async t => {
  const { root, store } = open(t, { store: two() })
  await settle()
  assert.equal(warned(root), true)
  await press(pendingTab(root))
  await press(button(byClass(root, 'jzt-mem-pair')[0], '保留原记忆'))
  assert.deepEqual(count(root), ['1'])
  await press(button(byClass(root, 'jzt-mem-pair')[0], '改用新内容'))
  assert.deepEqual(count(root), ['0'])
  assert.equal(warned(root), false)
  assert.equal(store.pending.length, 0)
})

test('没有待确认的条目时条数为 0，不警示，也没有提示', async t => {
  const { root } = open(t, { store: createStore([ORIGINAL], { settings: SETTINGS }) })
  await settle()
  assert.ok(pendingTab(root))
  assert.deepEqual(count(root), ['0'])
  assert.equal(warned(root), false)
  assert.deepEqual(notice(root), [])
})

test('读取待确认失败（不是 503）时只是不显示待确认的条数，页面其他部分照常', async t => {
  const store = two()
  store.pendingError = { status: 500, message: '记忆插件内部错误，详情见 Host 日志。' }
  const { root, events } = open(t, { store })
  await settle()
  assert.deepEqual(count(root), [])
  assert.deepEqual(notice(root), [])
  assert.ok(memoryRow(root, 'PA'))
  assert.ok(!textOf(root).includes('记忆插件不可用'))
  assert.deepEqual(events.notify, [])
})

test('读取待确认返回 503 时整页显示“记忆插件不可用”', async t => {
  const store = two()
  store.pendingError = { status: 503, message: '记忆不可用：迁移失败' }
  const { root } = open(t, { store })
  await settle()
  has(textOf(root), '记忆插件不可用', '迁移失败')
  assert.equal(findAll(root, node => node.props.role === 'tab').length, 0)
})

test('页面加载时读取一次待确认；卸载后读取被取消，不再更新页面也不提示', async t => {
  const store = two(), api = store.api()
  let finish
  const page = mountPage({ api: { ...api, pending: () => { store.calls.push(['pending']); return new Promise((_, fail) => { finish = fail }) } },
    writes: createWrites(), pollMs: 5, saveFile: () => {} })
  await settle()
  assert.equal(store.calls.filter(call => call[0] === 'pending').length, 1)
  page.unmount()
  finish(Object.assign(new Error('aborted'), { name: 'AbortError' }))
  await settle()
  assert.deepEqual(page.events.notify, [])
})
