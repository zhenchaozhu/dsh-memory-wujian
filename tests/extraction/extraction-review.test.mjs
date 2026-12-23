// Automatic extraction (ticket 06), review fixes: an add that conflicts with a pinned item waits
// for the user, failures are logged by category only, a fork's inherited prefix is not
// extracted, "关于我" also blocks updates, and scheduled runs are known by their id alone.
import test from 'node:test'
import assert from 'node:assert/strict'
import { extractionHost, fakeSession, ops, until } from '../support/extraction-host.mjs'
import { createItem, getItem, listItems } from '../../store/memory.mjs'
import { searchMemories } from '../../store/search.mjs'
import { corePreferences } from '../../store/injection.mjs'
import { extractionLog } from '../../store/extraction.mjs'

const PREF = '以后日报都别写总结了，只列今天具体改了哪些地方就行，这个习惯一直保持下去'
const wait = ms => new Promise(done => setTimeout(done, ms))
const text = call => call.messages.map(message => message.content.map(block => block.text).join('')).join('\n')
const add = (content, type = 'feedback') => ({ op: 'add', type, durability: 'permanent', projectScoped: false, content, why: '长期偏好' })
const brought = (home, marker) => [...corePreferences(home), ...searchMemories(home, { query: marker, limit: 20 })].some(row => row.content.includes(marker))

test('add 与同类型、同范围且有共同词的 pinned 条目冲突时另存待确认，不覆盖原条目、不带入', async t => {
  const host = await extractionHost(t)
  const p1 = createItem(host.home, { content: '汇报一律用文字段落 P1', type: 'feedback' }).item
  host.reply(() => ops(add('汇报一律用表格 PC')))
  const s = fakeSession(host)
  s.turn(PREF)
  await until(() => extractionLog(host.home, s.session.id).length, '提取完成')
  const created = listItems(host.home).find(row => row.content === '汇报一律用表格 PC')
  assert.deepEqual([created?.status, created?.pendingOf, created?.origin], ['pending', p1.id, 'auto'])
  assert.deepEqual(getItem(host.home, p1.id), p1)
  assert.equal(brought(host.home, 'PC'), false)
})

test('add 与 pinned 条目没有共同词时照常新增为 active', async t => {
  const host = await extractionHost(t)
  createItem(host.home, { content: '汇报一律用文字段落 P1', type: 'feedback' })
  host.reply(() => ops(add('代码评审先看测试用例 R9')))
  const s = fakeSession(host)
  s.turn(PREF)
  await until(() => extractionLog(host.home, s.session.id).length, '提取完成')
  const created = listItems(host.home).find(row => row.content === '代码评审先看测试用例 R9')
  assert.deepEqual([created?.status, created?.pendingOf], ['active', null])
})

test('命中多条 pinned 时指向共同词最多的那条', async t => {
  const host = await extractionHost(t)
  createItem(host.home, { content: '汇报格式固定 Q1', type: 'feedback' })
  const best = createItem(host.home, { content: '汇报一律用文字段落 Q2', type: 'feedback' }).item
  createItem(host.home, { content: '汇报一律用文字段落 Q3', type: 'user' })
  host.reply(() => ops(add('汇报一律用表格 Q4')))
  const s = fakeSession(host)
  s.turn(PREF)
  await until(() => extractionLog(host.home, s.session.id).length, '提取完成')
  assert.equal(listItems(host.home).find(row => row.content === '汇报一律用表格 Q4')?.pendingOf, best.id)
})

test('提取失败时日志与警告只有固定分类，不含提供方返回的原文', async t => {
  const host = await extractionHost(t)
  const seen = []
  t.mock.method(console, 'warn', (...args) => { seen.push(args.map(String).join(' ')) })
  const marker = `LEAK${Math.random().toString(36).slice(2)}`
  const answers = [Object.assign(new Error(`upstream body ${marker}`), { status: 502 }), `not json ${marker}`]
  host.reply(() => answers.shift())
  const s = fakeSession(host)
  s.turn(PREF)
  await until(() => extractionLog(host.home, s.session.id).length === 2, '两次失败')
  const log = extractionLog(host.home, s.session.id)
  assert.deepEqual(log.map(row => row.error), ['http_502', 'invalid_json'])
  const all = JSON.stringify(log) + host.warnings.join('\n') + seen.join('\n')
  assert.equal(all.includes(marker), false, all)
})

test('分叉会话不提取继承来的前缀', async t => {
  const host = await extractionHost(t)
  for (const where of ['session', 'header']) {
    const s = fakeSession(host)
    const inherited = [['turn/start', { turn: 1 }],
      ['user/message', { role: 'user', content: [{ type: 'text', text: `${PREF} INH-${where}` }], source: { kind: 'user' } }],
      ['turn/end', { turn: 1, reason: { kind: 'completed' } }]]
    for (const [type, data] of inherited) s.log.push({ type, seq: s.log.length, time: Date.now(), data })
    if (where === 'session') s.session.inheritedEventCount = 3
    else s.session.header.inheritedEventCount = 3
    s.turn(`${PREF} OWN-${where}`)
  }
  await until(() => host.calls.length === 2, '两个提取请求')
  const all = host.calls.map(text).join('\n')
  for (const where of ['session', 'header']) {
    assert.ok(all.includes(`OWN-${where}`), `OWN-${where}`)
    assert.equal(all.includes(`INH-${where}`), false, `INH-${where}`)
  }
})

test('update 后的内容在“关于我”里已有时丢弃这次 update', async t => {
  const host = await extractionHost(t, { about: '# 用户设定\n我在华东区负责渠道 AB2\n' })
  const item = createItem(host.home, { content: '负责某个区域的渠道 E6', type: 'user' }, { origin: 'auto', source: 'old' }).item
  host.reply(() => ops({ op: 'update', targetId: item.id, type: 'user', durability: 'permanent', projectScoped: false,
    content: ' 我在华东区负责渠道 AB2 ', why: '身份背景' }))
  const s = fakeSession(host)
  s.turn(PREF)
  await until(() => extractionLog(host.home, s.session.id).length, '提取完成')
  assert.deepEqual(getItem(host.home, item.id), item)
})

test('首条消息恰好以定时任务说明开头的普通会话照常提取；定时任务只按会话 id 识别', async t => {
  const host = await extractionHost(t)
  fakeSession(host).turn(`【定时任务 · 无人值守执行】\n${PREF} NOTE1`)
  await until(() => host.calls.length === 1, '普通会话的提取')
  fakeSession(host, { id: 'session-schedule-run-2' }).turn(PREF)
  await wait(150)
  assert.equal(host.calls.length, 1)
  assert.ok(text(host.calls[0]).includes('NOTE1'))
})
