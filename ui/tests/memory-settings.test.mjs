// Page tests for the long-term memory settings page against a mocked internal API.
process.env.TZ = 'Asia/Shanghai'
import test from 'node:test'
import assert from 'node:assert/strict'
import { byClass, byLabel, button, click, enter, findAll, input, mountPage, press, settle, textOf } from './page-harness.mjs'
import { createStore, item } from './fake-api.mjs'
import { createWrites } from '../writes.js'
import { showTab } from './views-fixture.mjs'

const U1 = item({ id: 'u1', content: '季度报告模板放在共享盘 U1', type: 'reference', durability: 'temporary', expiresAt: '2099-01-01T08:00:00.000Z',
  origin: 'auto', source: 'SU', useCount: 1, lastUsedAt: '2026-12-02T01:30:00.000Z' })
const U2 = item({ id: 'u2', content: '回复先给结论 U2', type: 'feedback', pinned: true, legacyLabel: '旧项目' })
const U3 = item({ id: 'u3', content: '这个项目用 pnpm U3', type: 'project', workspace: '/w1', origin: 'conversation', source: 'S3' })
const U4 = item({ id: 'u4', content: '我是产品经理 U4', type: 'user', status: 'disabled' })

function open(t, items = [U1, U2, U3, U4], options = {}) {
  const store = options.store ?? createStore(items, { coreIds: ['u2'] })
  const writes = createWrites()
  const page = mountPage({ api: store.api(), writes, focusId: options.focusId, saveFile: options.saveFile ?? (() => {}) })
  t.after(() => page.unmount())
  return { store, writes, ...page }
}
const row = (root, marker) => {
  const found = byClass(root, 'jzt-mem-item').find(node => textOf(node).includes(marker))
  assert.ok(found, `列表里没有 ${marker}`)
  return found
}
const rows = root => byClass(root, 'jzt-mem-item').map(node => textOf(node).match(/U\d|N\d|\w+$/)?.[0])
const dialog = root => findAll(root, node => node.props.role === 'dialog')[0]

test('每条显示适用范围、来源、临时与到期日、最近使用时间与次数，核心偏好与 pinned 有各自标识', async t => {
  const { root, events } = open(t)
  await settle()
  const u1 = textOf(row(root, 'U1')), u2 = textOf(row(root, 'U2'))
  for (const text of ['账号级', '自动记住', '临时 · 2099-01-01 到期', '最近使用 2026-12-02 09:30 · 共 1 次']) assert.ok(u1.includes(text), `U1 缺少：${text}`)
  assert.ok(!u1.includes('每次带入') && !u1.includes('整理时不会改写'))
  for (const text of ['账号级', '手动添加', '长期', '尚未使用', '每次带入', '整理时不会改写']) assert.ok(u2.includes(text), `U2 缺少：${text}`)
  assert.ok(textOf(row(root, 'U3')).includes('/w1'))
  const u4 = textOf(row(root, 'U4'))
  assert.ok(u4.includes('已停用'))
  await press(button(row(root, 'U1'), '来源会话'))
  assert.deepEqual(events.openSource, ['SU'])
  assert.equal(findAll(row(root, 'U2'), node => textOf(node).trim() === '来源会话').length, 0, '没有来源会话的条目不显示来源链接')
})

test('过期的临时记忆显示已停用，只保留编辑和忘记；手动停用的记忆仍可启用', async t => {
  const expired = item({ id: 'u5', content: '已到期的约定 U5', type: 'reference', durability: 'temporary',
    expiresAt: '2020-01-01T00:00:00.000Z', status: 'disabled', expired: true })
  const { root } = open(t, [expired, U4])
  await settle()
  const entry = row(root, 'U5')
  assert.match(textOf(entry), /已停用/)
  assert.deepEqual(findAll(entry, node => node.tag === 'button').map(textOf), ['编辑', '忘记'])
  assert.ok(button(row(root, 'U4'), '启用'))
})

test('总开关与记忆方式显示已保存的值，切换后按插件返回的值显示', async t => {
  const { root, store } = open(t)
  await settle()
  await showTab(root, '设置')
  const mode = byLabel(root, '记忆方式')
  assert.deepEqual(findAll(mode, node => node.tag === 'option').map(textOf), ['自动记住', '仅在我要求时记住'])
  assert.equal(mode.props.value, 'auto')
  await press(byLabel(root, '使用长期记忆'))
  assert.deepEqual(store.calls.find(call => call[0] === 'saveSettings'), ['saveSettings', { enabled: false }])
  assert.equal(byLabel(root, '使用长期记忆').props['aria-checked'], 'false')
  await press(byLabel(root, '使用长期记忆'))
  await input(root, '记忆方式', 'explicit')
  assert.deepEqual(store.settings, { enabled: true, mode: 'explicit' })
})

test('搜索与筛选交给插件接口，列表显示接口返回的条目', async t => {
  const { root, store } = open(t)
  await settle()
  await input(root, '范围筛选', '/w1')
  assert.deepEqual(rows(root), ['U3'])
  await input(root, '范围筛选', '')
  await input(root, '状态筛选', 'disabled')
  assert.deepEqual(rows(root), ['U4'])
  await input(root, '状态筛选', '')
  await input(root, '搜索记忆', '结论')
  await enter(root, '搜索记忆')
  assert.deepEqual(rows(root), ['U2'])
  assert.deepEqual(store.calls.filter(call => call[0] === 'list').at(-1)[1], { q: '结论', scope: '', status: '' })
  const scopes = findAll(byLabel(root, '范围筛选'), node => node.tag === 'option').map(textOf)
  assert.deepEqual(scopes, ['全部范围', '账号级', '/w1'])
})

test('编辑用“适用范围”代替项目标签，首版标签只读显示；保存后列表显示插件确认的内容', async t => {
  const { root, store, events } = open(t)
  await settle()
  await press(button(row(root, 'U2'), '编辑'))
  const editor = dialog(root)
  assert.equal(editor.props['aria-label'], '编辑记忆')
  assert.ok(textOf(editor).includes('首版项目标签：旧项目（只读）'))
  assert.equal(byLabel(editor, '项目标签'), undefined)
  assert.equal(byLabel(editor, '记忆类型'), undefined)
  assert.equal(byLabel(editor, '适用范围').props.value, 'all')
  await input(editor, '记忆内容', '回复先给结论再展开 UD')
  await input(editor, '适用范围', 'workspace')
  await input(editor, '工作区路径', '/w1')
  await click(editor, '保存')
  assert.deepEqual(store.calls.find(call => call[0] === 'update'), ['update', 'u2', 1,
    { content: '回复先给结论再展开 UD', durability: 'permanent', expiresAt: null, workspace: '/w1', isCore: false }])
  assert.equal(dialog(root), undefined)
  assert.ok(textOf(row(root, 'UD')).includes('/w1'))
  assert.ok(events.notify.includes('记忆已保存'))
})

test('两处同时编辑同一条：先保存的生效，后保存的一方收到冲突提示且不覆盖', async t => {
  const store = createStore([U1, U2, U3, U4], { coreIds: ['u2'] })
  const x = open(t, undefined, { store }), y = open(t, undefined, { store })
  await settle()
  await press(button(row(x.root, 'U2'), '编辑'))
  await press(button(row(y.root, 'U2'), '编辑'))
  await input(dialog(x.root), '记忆内容', '回复先给结论 UX')
  await input(dialog(y.root), '记忆内容', '回复先给结论 UY')
  await click(dialog(x.root), '保存')
  await click(dialog(y.root), '保存')
  assert.ok(textOf(dialog(y.root)).includes('这条记忆已在别处修改'), 'Y 的编辑框显示冲突')
  assert.ok(y.events.notify.some(message => /已在别处修改/.test(message)))
  assert.equal(store.items.find(entry => entry.id === 'u2').content, '回复先给结论 UX')
  assert.ok(textOf(row(y.root, 'UX')), 'Y 的列表已刷新为最新内容')
})

test('两处编辑不同条目互不冲突', async t => {
  const store = createStore([U1, U2, U3, U4], { coreIds: ['u2'] })
  const x = open(t, undefined, { store }), y = open(t, undefined, { store })
  await settle()
  await press(button(row(x.root, 'U2'), '编辑'))
  await press(button(row(y.root, 'U4'), '编辑'))
  await input(dialog(x.root), '记忆内容', '回复先给结论 UX')
  await input(dialog(y.root), '记忆内容', '我是产品负责人 UY')
  await click(dialog(x.root), '保存')
  await click(dialog(y.root), '保存')
  assert.equal(dialog(x.root), undefined)
  assert.equal(dialog(y.root), undefined)
  assert.ok(![...x.events.notify, ...y.events.notify].some(message => /已在别处修改/.test(message)))
  assert.deepEqual(['u2', 'u4'].map(id => store.items.find(entry => entry.id === id).content), ['回复先给结论 UX', '我是产品负责人 UY'])
})

test('后台写入新条目期间，正在编辑的内容可以正常保存，新条目随后出现在列表中', async t => {
  const { root, store, events } = open(t)
  await settle()
  await press(button(row(root, 'U2'), '编辑'))
  await input(dialog(root), '记忆内容', '回复先给结论 UE')
  // Automatic extraction adds an item while the editor is open.
  store.items.unshift(item({ id: 'un', content: '用户常用飞书 UN', type: 'reference', origin: 'auto', source: 'S9' }))
  await click(dialog(root), '保存')
  assert.equal(dialog(root), undefined)
  assert.ok(!events.notify.some(message => /已在别处修改/.test(message)))
  assert.equal(store.items.find(entry => entry.id === 'u2').content, '回复先给结论 UE')
  assert.ok(textOf(row(root, 'UN')))
})

test('停用只在插件确认后显示；写入未确认时报告有未完成的写入，等待方法在确认后返回', async t => {
  const { root, store, writes } = open(t)
  await settle()
  store.hold = true
  await press(button(row(root, 'U2'), '停用'))
  assert.ok(!textOf(row(root, 'U2')).includes('已停用'), '确认前不显示为已停用')
  assert.equal(writes.pending(), true)
  let settled = false
  const waiting = writes.settled().then(() => { settled = true })
  await settle()
  assert.equal(settled, false)
  store.release()
  await waiting
  await settle()
  assert.equal(writes.pending(), false)
  assert.ok(textOf(row(root, 'U2')).includes('已停用'))
  assert.deepEqual(store.calls.find(call => call[0] === 'update'), ['update', 'u2', 1, { status: 'disabled' }])
})

test('忘记：确认框说明内容会被清除，没有“不再自动记住”勾选框，确认后从列表消失', async t => {
  const { root, store } = open(t)
  await settle()
  await press(button(row(root, 'U1'), '编辑'))
  await click(dialog(root), '忘记这条记忆')
  const confirm = findAll(root, node => node.props.role === 'alertdialog')[0]
  assert.ok(textOf(confirm).includes('不会再自动记住'))
  assert.equal(findAll(confirm, node => node.tag === 'input').length, 0)
  await click(confirm, '确认忘记')
  assert.deepEqual(store.calls.find(call => call[0] === 'forget'), ['forget', 'u1', 1])
  assert.equal(byClass(root, 'jzt-mem-item').some(node => textOf(node).includes('U1')), false)
})

test('导入首版导出的文件：文件内容原样交给插件，提示导入条数并刷新列表', async t => {
  const { root, store, events } = open(t, [])
  await settle()
  const file = { items: [{ id: 'v1', text: 'I1-工作背景', category: '工作背景', project: '', enabled: true }, { text: 'I2-沟通偏好', category: '沟通偏好', enabled: false }] }
  const picker = byLabel(root, '导入文件')
  await picker.props.onChange({ target: { files: [{ size: 200, text: async () => JSON.stringify(file) }], value: 'x' } })
  await settle()
  assert.deepEqual(store.calls.find(call => call[0] === 'importFile'), ['importFile', file])
  assert.ok(events.notify.includes('已导入 2 条记忆。启用中的记忆超过 256 条时，超出的部分会在下次整理时归档。'), JSON.stringify(events.notify))
  assert.ok(textOf(row(root, 'I1-')))
  await picker.props.onChange({ target: { files: [{ size: 10, text: async () => '{ broken' }], value: 'x' } })
  await settle()
  assert.ok(events.notify.includes('导入失败：文件不是合法的 JSON'))
})

test('导入的文件里有无效条目：有效的照常导入，提示成功与跳过的条数', async t => {
  const { root, events } = open(t, [])
  await settle()
  const file = { items: [{ text: 'J1-' + '长'.repeat(4997) }, { text: 'J2-' + '长'.repeat(4998) }, { text: 'J3-正常' }] }
  await byLabel(root, '导入文件').props.onChange({ target: { files: [{ size: 30000, text: async () => JSON.stringify(file) }], value: 'x' } })
  await settle()
  assert.ok(events.notify.includes('已导入 2 条记忆，跳过 1 条。启用中的记忆超过 256 条时，超出的部分会在下次整理时归档。'), JSON.stringify(events.notify))
  assert.ok(textOf(row(root, 'J3-')))
})

test('导出：把插件导出的内容保存为文件', async t => {
  const saved = []
  const { root } = open(t, [U2], { saveFile: (name, text) => saved.push([name, JSON.parse(text)]) })
  await settle()
  await click(root, '导出')
  assert.equal(saved.length, 1)
  assert.equal(saved[0][0], '小智的长期记忆.json')
  assert.deepEqual(saved[0][1].items.map(entry => entry.content), ['回复先给结论 U2'])
})

test('插件接口不可用（如迁移失败）时显示“记忆插件不可用”及原因，不显示列表', async t => {
  const store = createStore([U1])
  store.unavailable = '记忆不可用：迁移失败：memory/entries.json 不是合法 JSON'
  const { root } = open(t, undefined, { store })
  await settle()
  const text = textOf(root)
  assert.ok(text.includes('记忆插件不可用'))
  assert.ok(text.includes('迁移失败：memory/entries.json 不是合法 JSON'))
  assert.equal(byClass(root, 'jzt-mem-item').length, 0)
  assert.equal(byLabel(root, '搜索记忆'), undefined)
})

test('首次读取记忆列表失败（不是 503）时显示读取失败和“重试”，点重试重新读取并显示列表', async t => {
  const store = createStore([U1, U2])
  store.listError = '读取失败：数据库忙'
  const { root } = open(t, undefined, { store })
  await settle()
  const text = textOf(root)
  assert.ok(text.includes('无法读取长期记忆') && text.includes('读取失败：数据库忙'), text)
  assert.ok(!text.includes('正在读取长期记忆…'))
  assert.ok(!text.includes('记忆插件不可用'))
  const lists = store.calls.filter(call => call[0] === 'list').length
  await click(root, '重试')
  assert.ok(textOf(root).includes('无法读取长期记忆'), '仍然失败时继续显示失败和重试')
  assert.equal(store.calls.filter(call => call[0] === 'list').length, lists + 1)
  store.listError = null
  await click(root, '重试')
  assert.deepEqual(rows(root), ['U1', 'U2'])
  assert.ok(!textOf(root).includes('无法读取长期记忆'))
})

test('focus-id 指向的条目在刷新后直接打开；已不存在时提示', async t => {
  const { root, store, events, focus } = open(t, undefined, { focusId: 'u3' })
  await settle()
  assert.equal(dialog(root)?.props['aria-label'], '编辑记忆')
  assert.equal(byLabel(dialog(root), '记忆内容').props.value, '这个项目用 pnpm U3')
  await click(dialog(root), '取消')
  const lists = store.calls.filter(call => call[0] === 'list').length
  await focus('gone')
  assert.ok(store.calls.filter(call => call[0] === 'list').length > lists, '打开前先刷新')
  assert.equal(dialog(root), undefined)
  assert.ok(events.notify.includes('这条记忆已被忘记'), events.notify.join('；'))
})
