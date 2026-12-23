// Automatic extraction (ticket 06): a Host stop still extracts once, within one shared time
// limit; after it starts no new request goes out, and once the store is closed nothing reopens it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extractionHost, fakeSession, until } from '../support/extraction-host.mjs'
import * as db from '../../store/db.mjs'
import { readCursor } from '../../store/extraction.mjs'
import { apply as extraction } from '../../extraction/index.mjs'

const PREF = '以后日报都别写总结了，只列今天具体改了哪些地方就行，这个习惯一直保持下去'
const wait = ms => new Promise(done => setTimeout(done, ms))
const hang = options => new Promise((_, fail) => options.signal.addEventListener('abort', () => fail(options.signal.reason), { once: true }))

test('stop 期间到达的回合结束不再发起新的提取请求', async t => {
  const host = await extractionHost(t, { idleMs: 20 })
  const first = fakeSession(host)
  first.turn('短消息 S1')
  let release
  const held = new Promise(done => { release = () => done('{"operations":[]}') })
  host.reply(() => host.calls.length === 1 ? held : '{"operations":[]}')
  const stopping = host.dispose()
  await until(() => host.calls.length === 1, '退出前的提取')
  fakeSession(host).turn(`${PREF} S2`)
  await wait(80)
  release()
  await stopping
  await wait(60)
  assert.equal(host.calls.length, 1)
})

test('模型挂住时 stop 在总时限内返回，中止请求且游标不前进', async t => {
  const host = await extractionHost(t, { idleMs: 60000, extraction: { stopMs: 150 } })
  host.reply(hang)
  const s = fakeSession(host)
  s.turn('短消息 S3')
  const started = Date.now()
  const late = new Promise((_, fail) => setTimeout(() => fail(new Error('stop 未在总时限内返回')), 1500))
  await Promise.race([host.dispose(), late])
  assert.ok(Date.now() - started < 1000, `${Date.now() - started} ms`)
  assert.equal(host.calls.length, 1)
  assert.equal(host.calls[0].prepareSignal?.aborted, true, 'Host 停止的信号传给 prepareCall')
  assert.equal(host.calls[0].signal.aborted, true)
  db.openStore(host.home)
  assert.equal(readCursor(host.home, s.session.id).nextSeq, 0)
})

test('stop 之后计时器到点或会话关闭，都不会重新打开已关闭的库', async t => {
  const home = mkdtempSync(join(tmpdir(), 'memory-stop-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const handlers = new Map(), calls = []
  // The idle request is still out when the Host stops and then fails, which used to re-arm the idle timer.
  const answers = [() => wait(80).then(() => 'not json'), async () => '{"operations":[]}']
  const ctx = {
    on: (name, fn) => handlers.set(name, fn), logger: { warn() {} },
    llm: { prepareCall: async () => ({ config: {}, async *stream() {
      const reply = await answers[Math.min(calls.push(1) - 1, 1)]()
      yield { type: 'text-delta', index: 0, text: reply }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }) },
  }
  db.openStore(home, { retry: true })
  const stop = extraction(ctx, { home, extraction: { idleMs: 20 } })
  const s = fakeSession({ ctx: { emit: (name, ...args) => handlers.get(name)?.(...args) } })
  s.turn(PREF)
  await until(() => calls.length === 1, '空闲提取')
  await stop()
  db.closeStore(home)
  // openStore creates <home>/memory on its way to the database: a reopen would bring it back.
  rmSync(home, { recursive: true, force: true })
  handlers.get('session/disposed')(s.session)
  await wait(150)
  assert.equal(existsSync(home), false, '库被重新打开')
  assert.equal(calls.length, 2, '空闲那次和 stop 里的一轮')
})
