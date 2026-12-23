// Auxiliary request days (ticket 07): the daily limit holds for the rest of the day and lifts on
// the next one, by the plugin's clock (config.now).
import test from 'node:test'
import assert from 'node:assert/strict'
import { extractionHost, fakeSession, until } from '../support/extraction-host.mjs'
import { extractionLog, readCursor } from '../../store/extraction.mjs'
import { getTodayUsage, recordUsage } from '../../store/usage.mjs'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

process.env.TZ = 'Asia/Shanghai'
const PREF = '以后日报都别写总结了，只列今天具体改了哪些地方就行，这个习惯一直保持下去'
const MORE = '另外日报里的链接都用完整地址不要用短链接还有周报格式也一样都保持这个习惯以后就一直这样写'
const wait = ms => new Promise(done => setTimeout(done, ms))
const text = call => call.messages.map(message => message.content.map(block => block.text).join('')).join('\n')
const OVER = { kind: 'extraction', usage: { inputTokens: 100000, outputTokens: 5000 } }

test('COST-015：当天超限时没有提取请求；时钟拨到次日后恢复提取，补上超限时未提取的内容', async t => {
  let clock = new Date('2026-12-04T04:00:00Z')
  const host = await extractionHost(t, { now: () => clock })
  recordUsage(host.home, OVER, clock)
  const s = fakeSession(host)
  s.turn(`${PREF} DAY1`)
  await until(() => extractionLog(host.home, s.session.id).find(row => row.status === 'over_limit'), '超限记录')
  await wait(150)
  assert.equal(host.calls.length, 0, '当天超限后没有提取请求')
  assert.equal(readCursor(host.home, s.session.id).nextSeq, 0, '游标不前进')
  clock = new Date('2026-12-05T04:00:00Z')
  s.turn(MORE)
  await until(() => host.calls.length, '次日的提取请求')
  assert.ok(text(host.calls[0]).includes('DAY1'), '超限时未提取的内容在次日补上')
})

/** The internal API of `host`: `call(path, method, body)` resolves with the parsed body and status. */
function api(host) {
  host.ctx.sessionPersistence.stat = async id => ({ header: { id, cwd: '/w1' }, eventCount: 0 })
  const { port, secret } = JSON.parse(readFileSync(join(host.home, 'memory/plugin-endpoint.json'), 'utf8'))
  return async (path, method = 'GET', body) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'content-type': 'application/json', 'x-memory-plugin-secret': secret },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: response.status, body: await response.json() }
  }
}

test('Q-22：“今天”按工作台最近一次上报的时区算；上海 12:30 记的一笔算进纽约的前一天', async t => {
  let clock = new Date('2026-12-04T04:30:00Z')
  const host = await extractionHost(t, { now: () => clock })
  const call = api(host)
  assert.equal((await call('/product/sessions/s-ny/memory-policy', 'PUT', { enabled: true, timeZone: 'America/New_York' })).status, 200)
  // 2026-12-04 12:30 in Shanghai (the Host) is 2026-12-03 23:30 in New York (the workbench).
  recordUsage(host.home, { kind: 'extraction', usage: { inputTokens: 40, outputTokens: 2 } }, clock)
  assert.equal(getTodayUsage(host.home, new Date('2026-12-03T15:00:00Z')).total, 42, '纽约 12-03 10:00 的当天包含这一笔')
  assert.equal(getTodayUsage(host.home, new Date('2026-12-04T06:00:00Z')).total, 0, '纽约 12-04 01:00 已是次日')
  // 2026-12-01 10:00 Shanghai is 2026-11-30 21:00 New York: November's usage there.
  recordUsage(host.home, { kind: 'extraction', usage: { inputTokens: 100, outputTokens: 0 } }, new Date('2026-12-01T02:00:00Z'))
  clock = new Date('2026-12-01T03:00:00Z')
  const view = (await call('/product/memory/settings')).body.usage
  assert.deepEqual([view.today.total, view.month.total], [100, 100], '纽约仍是 11-30：当天与 11 月都只有这一笔')
  clock = new Date('2026-12-04T06:00:00Z')
  assert.equal((await call('/product/memory/settings')).body.usage.month.total, 42, '纽约 12 月只有 12-03 那一笔')
})

test('空闲时间存在插件里：默认取 config.extraction.idleMs；改过之后，下一次排空闲计时器就按新值', async t => {
  const host = await extractionHost(t, { idleMs: 30 })
  const call = api(host)
  assert.equal((await call('/product/memory/settings')).body.idleMs, 30)
  assert.equal((await call('/product/memory/settings', 'PUT', { idleMs: 1000 })).status, 200)
  fakeSession(host).turn(PREF)
  await wait(400)
  assert.equal(host.calls.length, 0, '还没到保存的空闲时间')
  await until(() => host.calls.length, '保存的空闲时间到点后的提取')
})
