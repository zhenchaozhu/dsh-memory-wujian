// Automatic extraction (ticket 06): when a session's new content is extracted, how the cursor
// keeps it to once, and which sessions are never extracted.
import test from 'node:test'
import assert from 'node:assert/strict'
import { extractionHost, fakeSession, ops, until } from '../support/extraction-host.mjs'
import { listItems } from '../../store/memory.mjs'
import { writePolicy } from '../../store/policy.mjs'
import { extractionLog } from '../../store/extraction.mjs'

const PREF = '以后日报都别写总结了，只列今天具体改了哪些地方就行，这个习惯一直保持下去'
const wait = ms => new Promise(done => setTimeout(done, ms))
const text = call => call.messages.map(message => message.content.map(block => block.text).join('')).join('\n')
const add = content => ops({ op: 'add', type: 'feedback', durability: 'permanent', projectScoped: false, content, why: '长期偏好' })

test('回合进行中不提取；同一次空闲里多轮对话只发一次请求，包含全部轮次', async t => {
  const host = await extractionHost(t, { idleMs: 60 })
  const s = fakeSession(host)
  // The idle timer runs on node:test's mocked setTimeout: the next turn starts 1 ms before the idle
  // time is up however slow the machine is, and the clock then runs far past it.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  s.turn(`${PREF} M12`)
  t.mock.timers.tick(59)
  s.append('turn/start', { turn: 9 })
  t.mock.timers.tick(60000)
  t.mock.timers.reset()
  // Real time for a request a fired timer would have started.
  await wait(100)
  assert.equal(host.calls.length, 0, '新回合开始后取消计时')
  s.turn(`${PREF} M13`)
  s.turn(`${PREF} M14`)
  await until(() => host.calls.length, '提取请求')
  await wait(150)
  assert.equal(host.calls.length, 1)
  for (const marker of ['M12', 'M13', 'M14']) assert.ok(text(host.calls[0]).includes(marker), marker)
})

test('非法 JSON 或请求失败时不写入、游标不前进，下次空闲重试同一段并成功', async t => {
  const host = await extractionHost(t)
  const answers = ['not json', new Error('timeout'), add('日报只列变化 M5')]
  host.reply(() => answers.shift())
  const s = fakeSession(host)
  s.turn(`${PREF} M5`)
  await until(() => host.calls.length === 1, '第一次提取')
  await wait(10)
  assert.equal(listItems(host.home).length, 0)
  await until(() => host.calls.length === 3, '两次重试')
  await until(() => listItems(host.home).length === 1, '重试成功写入')
  for (const call of host.calls) assert.ok(text(call).includes('M5'))
  await wait(120)
  assert.equal(host.calls.length, 3, '成功后没有新内容就不再请求')
  assert.deepEqual(extractionLog(host.home, s.session.id).map(row => row.status), ['failed', 'failed', 'done'])
})

test('同一段连续 3 次失败后跳过并记录，之后的提取只含新内容', async t => {
  const host = await extractionHost(t)
  host.reply(() => 'not json')
  const s = fakeSession(host)
  s.turn(`${PREF} M7`)
  await until(() => host.calls.length === 3, '三次失败')
  await wait(120)
  assert.equal(host.calls.length, 3, '第 3 次失败后不再重试该段')
  assert.deepEqual(extractionLog(host.home, s.session.id).map(row => row.status), ['failed', 'failed', 'skipped'])
  host.reply(() => '{"operations":[]}')
  s.turn(`${PREF} M8`)
  await until(() => host.calls.length === 4, '新内容的提取')
  assert.ok(!text(host.calls[3]).includes('M7') && text(host.calls[3]).includes('M8'))
})

test('已提取的内容不再提取：再次收到回合结束（重放、重启后恢复）也不发请求，下一段只含新消息', async t => {
  const host = await extractionHost(t)
  const s = fakeSession(host)
  s.turn(`${PREF} M10`)
  await until(() => extractionLog(host.home, s.session.id).length === 1, '第一次提取完成')
  s.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await wait(120)
  assert.equal(host.calls.length, 1)
  // A Host restart starts a new plugin instance on the same store: the cursor still holds.
  const again = await extractionHost(t, { home: host.home })
  const restored = fakeSession(again, { id: s.session.id })
  restored.log.push(...s.log)
  restored.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await wait(120)
  assert.equal(again.calls.length, 0)
  s.turn(`${PREF} M11`)
  await until(() => host.calls.length === 2, '第二段提取')
  assert.ok(text(host.calls[1]).includes('M11') && !text(host.calls[1]).includes('M10'))
})

test('新增用户文字不足 30 字时先不提取；30 字照常；最早一条未提取消息超过 30 分钟时也提取', async t => {
  const host = await extractionHost(t)
  const short = fakeSession(host)
  short.turn('一二三四五六七八九十一二三四五六七八九十一二三四五六七八九')
  const enough = fakeSession(host)
  enough.turn('一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十')
  await until(() => host.calls.length, '30 字的提取')
  await wait(120)
  assert.deepEqual(host.calls.map(call => call.sessionId), [enough.session.id])
  const old = fakeSession(host)
  old.turn('十个字的短消息呀呀', '好', { time: Date.now() - 31 * 60000 })
  old.turn('五个字消息')
  await until(() => host.calls.length === 2, '超过 30 分钟的提取')
  assert.ok(text(host.calls[1]).includes('十个字的短消息') && text(host.calls[1]).includes('五个字消息'))
})

test('关闭记忆的会话、总开关关闭、仅在我要求时记住、定时任务执行会话与子会话都不提取', async t => {
  const host = await extractionHost(t)
  writePolicy(host.home, 'session-off', false, '/w1')
  fakeSession(host, { id: 'session-off' }).turn(PREF)
  fakeSession(host, { id: 'session-schedule-run-1' }).turn(PREF)
  fakeSession(host, { origin: 'subagent' }).turn(PREF)
  await wait(150)
  // Mode and master switch change through the settings interface, as the settings page changes them.
  const settings = async change => assert.equal((await host.call('/product/memory/settings', 'PUT', change)).status, 200)
  await settings({ mode: 'explicit' })
  fakeSession(host).turn(PREF)
  await wait(150)
  await settings({ mode: 'auto', enabled: false })
  fakeSession(host).turn(PREF)
  await wait(150)
  assert.equal(host.calls.length, 0)
  await settings({ enabled: true })
  fakeSession(host).turn(PREF)
  await until(() => host.calls.length === 1, '恢复后照常提取')
})

test('会话被关闭或 Host 退出时，不等空闲也不看字数门槛，立即提取未提取的内容', async t => {
  const host = await extractionHost(t, { idleMs: 60000 })
  const closed = fakeSession(host)
  closed.turn('短消息 M15')
  host.ctx.emit('session/disposed', closed.session)
  await until(() => host.calls.length === 1, '关闭时的提取')
  const archived = fakeSession(host)
  archived.turn('短消息 M16')
  host.ctx.emit('workspace/session-archived', { sessionId: archived.session.id })
  await until(() => host.calls.length === 2, '归档时的提取')
  host.reply(() => add('退出前记住 M17'))
  fakeSession(host).turn('短消息 M17')
  await host.dispose()
  assert.equal(host.calls.length, 3, 'Host 退出前发出')
  assert.ok(text(host.calls[2]).includes('M17'))
  assert.equal(listItems(host.home).length, 1, '退出前写入完成')
})
