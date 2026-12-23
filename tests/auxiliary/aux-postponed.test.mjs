// Extraction postponed over the daily limit (ticket 07, spec 每日上限: 游标不前进，次日继续): a session
// postponed while closing, or at a Host stop, is extracted from its cursor once the day has changed,
// reading its events back from DSH session persistence: at the next start, at the periodic check,
// or after any other request is accounted.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { extractionHost, fakeSession, until } from '../support/extraction-host.mjs'
import { closeStore } from '../../store/db.mjs'
import { extractionLog, readCursor } from '../../store/extraction.mjs'
import { recordUsage } from '../../store/usage.mjs'

process.env.TZ = 'Asia/Shanghai'
const PREF = '以后日报都别写总结了，只列今天具体改了哪些地方就行，这个习惯一直保持下去'
const wait = ms => new Promise(done => setTimeout(done, ms))
const text = call => call.messages.map(message => message.content.map(block => block.text).join('')).join('\n')
const OVER = { kind: 'extraction', usage: { inputTokens: 100000, outputTokens: 5000 } }
const DAY = new Date('2026-12-04T04:00:00Z'), NEXT = new Date('2026-12-05T04:00:00Z')
const overLimit = (host, s) => until(() => extractionLog(host.home, s.session.id).find(row => row.status === 'over_limit'), '超限记录')

/** A session that ends over the daily limit and is closed: postponed when closing. */
async function closedOverLimit(host, marker) {
  recordUsage(host.home, OVER, DAY)
  const s = fakeSession(host)
  s.turn(`${PREF} ${marker}`)
  host.ctx.emit('session/disposed', s.session)
  await overLimit(host, s)
  return s
}

test('超限当天在关闭时被推迟的会话：次日插件重启后读回会话事件，从游标处补提', async t => {
  let clock = DAY
  const first = await extractionHost(t, { idleMs: 60000, now: () => clock })
  const s = await closedOverLimit(first, 'CLS1')
  await first.dispose()
  closeStore(first.home)
  assert.equal(first.calls.length, 0, '当天没有提取请求')
  clock = NEXT
  const host = await extractionHost(t, { home: first.home, idleMs: 60000, now: () => clock })
  await until(() => host.calls.length, '次日启动后的补提')
  assert.ok(text(host.calls[0]).includes('CLS1'), '补提的是超限时未提取的内容')
  await until(() => readCursor(host.home, s.session.id).nextSeq === s.log.length, '游标前进到会话末尾')
})

test('超限当天已关闭的会话：定时检查发现已到次日，补提这段内容', async t => {
  let clock = DAY
  const host = await extractionHost(t, { idleMs: 60000, now: () => clock, extraction: { checkMs: 50 } })
  await closedOverLimit(host, 'CLS2')
  await wait(150)
  assert.equal(host.calls.length, 0, '当天的定时检查不补提')
  clock = NEXT
  await until(() => host.calls.length, '次日定时检查后的补提')
  assert.ok(text(host.calls[0]).includes('CLS2'))
})

test('停止期间正在读回已删除会话的补提，不会在关库之后重新打开库', async t => {
  let clock = DAY
  const first = await extractionHost(t, { idleMs: 60000, now: () => clock })
  const s = await closedOverLimit(first, 'CLS4')
  await first.dispose()
  closeStore(first.home)
  clock = NEXT
  // The stored session is read back slowly and turns out deleted: the sweep ends after the stop.
  let release
  const gate = new Promise(done => { release = done })
  const host = await extractionHost(t, { home: first.home, idleMs: 60000, now: () => clock,
    persistence: { async open() { await gate; throw Object.assign(new Error('gone'), { name: 'SessionPersistenceNotFoundError' }) } } })
  await host.dispose()
  closeStore(host.home)
  // Closing checkpoints and removes the write-ahead log; a write after the stop would open it again.
  const wal = join(host.home, 'memory', 'memory.db-wal')
  assert.equal(existsSync(wal), false, '关库后没有写前日志')
  release()
  await wait(50)
  assert.equal(existsSync(wal), false, '停止之后补提不再打开库写入')
  assert.equal(readCursor(first.home, s.session.id) === undefined, false)
})

test('超限当天已关闭的会话：次日另一会话的请求记账之后，补提这段内容', async t => {
  let clock = DAY
  const host = await extractionHost(t, { now: () => clock })
  await closedOverLimit(host, 'CLS3')
  clock = NEXT
  fakeSession(host).turn(`${PREF} OTHER`)
  await until(() => host.calls.some(call => text(call).includes('CLS3')), '记账后的补提')
  assert.ok(text(host.calls[0]).includes('OTHER'), '先是次日这一会话自己的提取')
})
