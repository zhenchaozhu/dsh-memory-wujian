// Page tests for the 记忆 tab: the search card, the list card's 记忆 / 待确认 / 已归档 switch with
// its counts, and each item's line of details and actions.
process.env.TZ = 'Asia/Shanghai'
import test from 'node:test'
import assert from 'node:assert/strict'
import { byClass, byLabel, button, click, enter, findAll, input, press, settle, textOf } from './page-harness.mjs'
import { createStore, item } from './fake-api.mjs'
import { SETTINGS, has, memoryRow, open, section, showTab, tab, tabLabel, until, view } from './views-fixture.mjs'

const isCard = node => String(node.props.class ?? '').split(/\s+/).includes('jzt-mem-card')
const cards = root => findAll(root, isCard).map(node => textOf(findAll(node, child => child.tag === 'h3')[0]).trim())
const classes = node => String(node?.props.class ?? '').split(/\s+/)
/** Each view's name and count, as the switch shows them. */
const counts = root => findAll(byLabel(root, '记忆视图'), node => node.props.role === 'tab')
  .map(node => [tabLabel(node), textOf(byClass(node, 'jzt-mem-count')[0] ?? { tag: '#comment' }).trim()])
const countNode = (root, label) => byClass(tab(root, label), 'jzt-mem-count')[0]
const lists = store => store.calls.filter(call => call[0] === 'list')

test('记忆标签先是“搜索记忆”，再是“记忆列表”；视图切换在记忆列表的标题右侧', async t => {
  const { root } = open(t)
  await settle()
  assert.deepEqual(cards(root).slice(0, 2), ['搜索记忆', '记忆列表'])
  assert.ok(byLabel(section(root, '搜索记忆'), '搜索记忆'))
  const head = byClass(section(root, '记忆列表'), 'jzt-mem-card-head')[0]
  assert.ok(byLabel(head, '记忆视图'), '视图切换在标题行里')
  assert.equal(findAll(root, node => node.props.role === 'tablist').length, 2, '页面标签和视图切换之外没有别的标签')
})

test('视图切换显示“记忆 N / 待确认 N / 已归档 N”；待确认大于 0 时用警示色，处理后条数随之更新', async t => {
  const { root } = open(t)
  await settle()
  assert.deepEqual(counts(root), [['记忆', '2'], ['待确认', '1'], ['已归档', '2']])
  assert.ok(classes(countNode(root, '待确认')).includes('jzt-mem-count-warn'))
  assert.ok(!classes(countNode(root, '记忆')).includes('jzt-mem-count-warn'))
  await view(root, '待确认')
  await click(byClass(root, 'jzt-mem-pair')[0], '保留原记忆')
  assert.deepEqual(counts(root)[1], ['待确认', '0'])
  assert.ok(!classes(countNode(root, '待确认')).includes('jzt-mem-count-warn'))
  await view(root, '已归档')
  await click(byClass(root, 'jzt-mem-archived')[0], '恢复')
  assert.deepEqual(counts(root), [['记忆', '3'], ['待确认', '0'], ['已归档', '1']])
})

test('记忆的条数是全部记忆的条数，不随搜索和筛选变化；忘记一条后减一', async t => {
  const { root } = open(t)
  await settle()
  await input(root, '范围筛选', '/w1')
  assert.deepEqual(counts(root)[0], ['记忆', '2'])
  await input(root, '范围筛选', '')
  await press(button(memoryRow(root, 'PA'), '忘记'))
  await click(findAll(root, node => node.props.role === 'alertdialog')[0], '确认忘记')
  assert.deepEqual(counts(root)[0], ['记忆', '1'])
})

test('适用范围、状态筛选和导入导出在记忆列表里，只在“记忆”视图显示', async t => {
  const { root } = open(t)
  await settle()
  const list = () => section(root, '记忆列表')
  for (const label of ['范围筛选', '状态筛选']) assert.ok(byLabel(list(), label), label)
  has(textOf(list()), '导入', '导出')
  await view(root, '待确认')
  for (const label of ['范围筛选', '状态筛选']) assert.equal(byLabel(list(), label), undefined, label)
})

test('搜索：输入停顿 300ms 后才调用检索接口，继续输入重新计时；结果里命中的词高亮', async t => {
  const store = createStore([item({ id: 'a', content: '回复先给结论再展开 SA' }), item({ id: 'b', content: '周报用表格 SB' })], { settings: SETTINGS })
  const { root } = open(t, { store })
  await settle()
  const before = lists(store).length
  // The page's own clock, so the pause is measured exactly however busy the test run is.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await input(root, '搜索记忆', '结')
  t.mock.timers.tick(150)
  await input(root, '搜索记忆', '结论')
  t.mock.timers.tick(299)
  await settle()
  assert.equal(lists(store).length, before, '停顿不到 300ms 不检索')
  t.mock.timers.tick(1)
  await settle()
  assert.deepEqual(lists(store).slice(before).map(call => call[1].q), ['结论'])
  t.mock.timers.tick(1000)
  await settle()
  assert.deepEqual(lists(store).slice(before).map(call => call[1].q), ['结论'], '只检索一次')
  t.mock.timers.reset()
  assert.ok(memoryRow(root, 'SA'))
  assert.equal(memoryRow(root, 'SB'), undefined)
  assert.deepEqual(byClass(memoryRow(root, 'SA'), 'jzt-mem-mark').map(node => textOf(node)), ['结论'])
  has(textOf(memoryRow(root, 'SA')), '回复先给结论再展开 SA')
  // Clearing the search shows the whole list again, without highlights.
  await input(root, '搜索记忆', '')
  await enter(root, '搜索记忆')
  assert.ok(memoryRow(root, 'SB'))
  assert.equal(byClass(root, 'jzt-mem-mark').length, 0)
})

test('高亮不区分大小写，多个词分别高亮', async t => {
  // The fake API returns items containing the whole query; the page highlights each word of it.
  const store = createStore([item({ id: 'a', content: 'pnpm repo 用 Pnpm 管理 REPO HM' })], { settings: SETTINGS })
  const { root } = open(t, { store })
  await settle()
  const marks = () => byClass(memoryRow(root, 'HM'), 'jzt-mem-mark').map(node => textOf(node))
  await input(root, '搜索记忆', 'pnpm')
  await enter(root, '搜索记忆')
  assert.deepEqual(marks(), ['pnpm', 'Pnpm'])
  await input(root, '搜索记忆', 'pnpm repo')
  await enter(root, '搜索记忆')
  assert.deepEqual(marks(), ['pnpm', 'repo', 'Pnpm', 'REPO'])
  has(textOf(memoryRow(root, 'HM')), 'pnpm repo 用 Pnpm 管理 REPO HM')
})

test('在待确认或已归档视图里搜索时切回“记忆”视图显示结果', async t => {
  const { root } = open(t)
  await settle()
  await view(root, '已归档')
  await input(root, '搜索记忆', 'PA')
  await enter(root, '搜索记忆')
  assert.equal(tab(root, '记忆').props['aria-selected'], 'true')
  assert.ok(memoryRow(root, 'PA'))
})

test('每条正文下方一行小字元信息，编辑、忘记在右侧；从列表直接忘记要先确认', async t => {
  const store = createStore([item({ id: 'r1', content: '回复先给结论 R1', type: 'feedback', pinned: true }),
    item({ id: 'r2', content: '本周五前交发票 R2', type: 'project', workspace: '/w1', durability: 'temporary', expiresAt: '2099-01-01T08:00:00.000Z', origin: 'auto',
      useCount: 3, lastUsedAt: '2026-12-02T01:30:00.000Z' })], { settings: SETTINGS, coreIds: ['r1'] })
  const { root } = open(t, { store })
  await settle()
  const meta = marker => textOf(byClass(memoryRow(root, marker), 'jzt-mem-meta')[0])
  has(meta('R1'), '账号级', '手动添加', '长期', '尚未使用', '每次带入', '整理时不会改写')
  has(meta('R2'), '/w1', '自动记住', '临时 · 2099-01-01 到期', '最近使用 2026-12-02 09:30 · 共 3 次')
  assert.ok(!meta('R2').includes('每次带入') && !meta('R2').includes('整理时不会改写'))
  const actions = textOf(byClass(memoryRow(root, 'R2'), 'jzt-mem-item-actions')[0])
  has(actions, '编辑', '忘记')
  await press(button(memoryRow(root, 'R2'), '忘记'))
  const confirm = findAll(root, node => node.props.role === 'alertdialog')[0]
  assert.ok(confirm)
  has(textOf(confirm), '不会再自动记住')
  await click(confirm, '取消')
  assert.equal(store.calls.filter(call => call[0] === 'forget').length, 0)
  assert.ok(memoryRow(root, 'R2'))
  store.hold = true
  await press(button(memoryRow(root, 'R2'), '忘记'))
  await click(findAll(root, node => node.props.role === 'alertdialog')[0], '确认忘记')
  assert.ok(memoryRow(root, 'R2'), '插件确认前仍显示')
  store.hold = false
  store.release()
  await settle()
  assert.deepEqual(store.calls.find(call => call[0] === 'forget'), ['forget', 'r2', 1])
  assert.equal(memoryRow(root, 'R2'), undefined)
})

test('从列表忘记时条目已在别处修改：提示冲突并刷新为最新内容，不删除', async t => {
  const store = createStore([item({ id: 'r1', content: '回复先给结论 R1' })], { settings: SETTINGS })
  const { root, events } = open(t, { store })
  await settle()
  Object.assign(store.items[0], { content: '回复先给结论再展开 R1', version: 2 })
  await press(button(memoryRow(root, 'R1'), '忘记'))
  await click(findAll(root, node => node.props.role === 'alertdialog')[0], '确认忘记')
  assert.ok(events.notify.includes('这条记忆已在别处修改，已刷新为最新内容。'), JSON.stringify(events.notify))
  has(textOf(memoryRow(root, 'R1')), '回复先给结论再展开 R1')
  assert.equal(store.items.length, 1)
})

test('设置标签里整理结束后，回到记忆标签时已归档的条数是新的', async t => {
  const { root, store } = open(t, { store: createStore([item({ id: 'k1', content: '日报只列变化 K1' })], { settings: SETTINGS }) })
  await settle()
  assert.deepEqual(counts(root)[2], ['已归档', '0'])
  await showTab(root, '设置')
  await click(section(root, '记忆整理'), '立即整理')
  store.archived.push({ id: 'k2', reason: 'exact', targetId: 'k1', batchId: 'b', archivedAt: '2026-12-02T01:30:00.000Z', item: item({ id: 'k2', content: '日报只列变化。K2' }) })
  store.finish({ archived: { exact: 1, expired: 0, similarity: 0, llm: 0 } })
  await until(() => textOf(section(root, '记忆整理')).includes('已完成'), '整理结束')
  await showTab(root, '记忆')
  await until(() => counts(root)[2][1] === '1', '已归档条数更新')
})
