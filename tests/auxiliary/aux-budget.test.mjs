// Auxiliary request accounting (ticket 07): each extraction request's TokenUsage is kept in four
// parts, summed per local day and month; over the daily limit no extraction request goes out and
// the cursor stays; a dedicated provider/model pair replaces the session's route.
import test from 'node:test'
import assert from 'node:assert/strict'
import { extractionHost, fakeSession, ops, until } from '../support/extraction-host.mjs'
import { SCHEMA_VERSION, closeStore, database } from '../../store/db.mjs'
import { extractionLog, readCursor } from '../../store/extraction.mjs'
import { getMonthUsage, getTodayUsage, recordUsage } from '../../store/usage.mjs'
import { readAuxConfig, writeAuxConfig } from '../../store/config.mjs'

const PREF = '以后日报都别写总结了，只列今天具体改了哪些地方就行，这个习惯一直保持下去'
const wait = ms => new Promise(done => setTimeout(done, ms))
const text = call => call.messages.map(message => message.content.map(block => block.text).join('')).join('\n')
const parts = (noCache, cached, completion, reasoning) => ({ promptTokensNoCache: noCache, promptTokensCached: cached, completionTokens: completion, reasoningTokens: reasoning })

test('一次提取请求的 usage 按四个分项记在会话日志里，并计入当天用量', async t => {
  // DSH TokenUsage: inputTokens is uncached input, cache reads/writes are separate, reasoningTokens is part of outputTokens.
  const host = await extractionHost(t, { usage: { inputTokens: 120, cacheReadTokens: 300, cacheWriteTokens: 7, outputTokens: 50, reasoningTokens: 20 } })
  const s = fakeSession(host)
  s.turn(PREF)
  await until(() => extractionLog(host.home, s.session.id).length, '提取记录')
  const [row] = extractionLog(host.home, s.session.id)
  assert.deepEqual(row.usage, parts(127, 300, 30, 20))
  assert.deepEqual(getTodayUsage(host.home), { ...parts(127, 300, 30, 20), total: 477 })
})

test('没有某个分项时记 0；输出不是合法 JSON 的请求也照常记账', async t => {
  const host = await extractionHost(t, { usage: { inputTokens: 10, outputTokens: 5 } })
  host.reply(() => '这不是 JSON')
  const s = fakeSession(host)
  s.turn(PREF)
  await until(() => extractionLog(host.home, s.session.id).length, '提取记录')
  const [row] = extractionLog(host.home, s.session.id)
  assert.equal(row.status, 'failed')
  assert.deepEqual(row.usage, parts(10, 0, 5, 0))
  assert.equal(getTodayUsage(host.home).total, 15)
})

test('提供方已计费的失败请求（出错事件带 usage）也记账，计入当天用量', async t => {
  const host = await extractionHost(t)
  host.reply(() => ({ usage: { inputTokens: 70, outputTokens: 3 }, finish: { kind: 'error', failure: { status: 500, message: 'upstream failed' } } }))
  const s = fakeSession(host)
  s.turn(PREF)
  await until(() => extractionLog(host.home, s.session.id).length, '提取记录')
  const [row] = extractionLog(host.home, s.session.id)
  assert.deepEqual([row.status, row.error], ['failed', 'http_500'])
  assert.deepEqual(row.usage, parts(70, 0, 3, 0))
  assert.equal(getTodayUsage(host.home).total, 73)
})

test('当天按 Host 本地日期累计，当月累计包含本月每一天', async t => {
  process.env.TZ = 'Asia/Shanghai'
  const host = await extractionHost(t)
  const now = new Date(), y = now.getFullYear(), m = now.getMonth(), d = now.getDate()
  const yesterday = new Date(y, m, d - 1, 12), tomorrow = new Date(y, m, d + 1, 12)
  recordUsage(host.home, { kind: 'extraction', usage: { inputTokens: 1, cacheReadTokens: 2, outputTokens: 3 } }, yesterday)
  // 00:30 local is the previous day in UTC: a UTC date would put it on yesterday.
  recordUsage(host.home, { kind: 'extraction', usage: { inputTokens: 10, cacheReadTokens: 20, outputTokens: 70, reasoningTokens: 40 } }, new Date(y, m, d, 0, 30))
  recordUsage(host.home, { kind: 'extraction', usage: { inputTokens: 100, cacheReadTokens: 200, outputTokens: 300 } }, tomorrow)
  assert.deepEqual(getTodayUsage(host.home), { ...parts(10, 20, 30, 40), total: 100 })
  const expected = { total: 100, ...parts(10, 20, 30, 40) }
  if (yesterday.getMonth() === m) Object.assign(expected, { total: expected.total + 6, promptTokensNoCache: 11, promptTokensCached: 22, completionTokens: 33 })
  if (tomorrow.getMonth() === m) Object.assign(expected, { total: expected.total + 600, promptTokensNoCache: expected.promptTokensNoCache + 100,
    promptTokensCached: expected.promptTokensCached + 200, completionTokens: expected.completionTokens + 300 })
  assert.deepEqual(getMonthUsage(host.home, y, m + 1), expected)
  assert.deepEqual(getMonthUsage(host.home, y - 1, m + 1), { ...parts(0, 0, 0, 0), total: 0 })
})

test('当天用量超过每日上限时不发提取请求，游标不动并记一条超限跳过；调高上限后补上未提取的内容', async t => {
  const host = await extractionHost(t)
  recordUsage(host.home, { kind: 'extraction', usage: { inputTokens: 100000, outputTokens: 5000 } })
  assert.equal(readAuxConfig(host.home).dailyLimit, 100000)
  const s = fakeSession(host)
  s.turn(`${PREF} OVR1`)
  await until(() => extractionLog(host.home, s.session.id).length, '超限记录')
  const [row] = extractionLog(host.home, s.session.id)
  await wait(150)
  assert.equal(host.calls.length, 0, '超限后没有提取请求')
  assert.equal(row.status, 'over_limit')
  assert.equal(readCursor(host.home, s.session.id).nextSeq, 0, '游标不前进')
  writeAuxConfig(host.home, { dailyLimit: 200000 })
  s.turn('另外日报里的链接都用完整地址不要用短链接还有周报格式也一样都保持这个习惯以后就一直这样写')
  await until(() => host.calls.length, '调高上限后的提取请求')
  assert.ok(text(host.calls[0]).includes('OVR1'), '超限时未提取的内容被补上')
})

test('当天用量恰好等于上限时还没有超过，照常提取', async t => {
  const host = await extractionHost(t)
  writeAuxConfig(host.home, { dailyLimit: 2000 })
  recordUsage(host.home, { kind: 'extraction', usage: { inputTokens: 1500, outputTokens: 500 } })
  fakeSession(host).turn(PREF)
  await until(() => host.calls.length, '提取请求')
})

test('前一天的用量不计入今天的上限', async t => {
  const host = await extractionHost(t)
  const now = new Date()
  recordUsage(host.home, { kind: 'extraction', usage: { inputTokens: 200000, outputTokens: 0 } }, new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12))
  fakeSession(host).turn(PREF)
  await until(() => host.calls.length, '提取请求')
})

test('专用模型：只配 provider 或只配 model 时拒绝保存；同时配置后提取请求发往该路由', async t => {
  const host = await extractionHost(t)
  assert.throws(() => writeAuxConfig(host.home, { provider: 'aux-p' }), error => error.status === 400)
  assert.throws(() => writeAuxConfig(host.home, { model: 'aux-m' }), error => error.status === 400)
  assert.throws(() => writeAuxConfig(host.home, { provider: 'aux-p', model: '' }), error => error.status === 400)
  assert.deepEqual(readAuxConfig(host.home), { provider: null, model: null, dailyLimit: 100000 })
  assert.deepEqual(writeAuxConfig(host.home, { provider: 'aux-p', model: 'aux-m' }), { provider: 'aux-p', model: 'aux-m', dailyLimit: 100000 })
  const s = fakeSession(host)
  s.turn(PREF)
  await until(() => host.calls.length, '提取请求')
  assert.equal(host.calls[0].prepared.provider, 'aux-p')
  assert.equal(host.calls[0].prepared.model, 'aux-m')
  await until(() => extractionLog(host.home, s.session.id).length, '提取记录')
  const [row] = extractionLog(host.home, s.session.id)
  assert.deepEqual([row.provider, row.model], ['aux-p', 'aux-m'])
  assert.deepEqual(writeAuxConfig(host.home, { provider: null, model: null }), { provider: null, model: null, dailyLimit: 100000 })
})

test('配置了专用模型时，会话还没有模型路由也照常提取', async t => {
  const host = await extractionHost(t)
  writeAuxConfig(host.home, { provider: 'aux-p', model: 'aux-m' })
  const s = fakeSession(host)
  s.session.requestHeader = () => ({})
  s.turn(PREF)
  await until(() => host.calls.length, '提取请求')
  assert.equal(host.calls[0].prepared.model, 'aux-m')
})

test('每日上限必须是非负整数', async t => {
  const host = await extractionHost(t)
  for (const dailyLimit of [-1, 1.5, '2000', null]) assert.throws(() => writeAuxConfig(host.home, { dailyLimit }), error => error.status === 400, String(dailyLimit))
  assert.equal(writeAuxConfig(host.home, { dailyLimit: 2000 }).dailyLimit, 2000)
})

test('schema 4 的账号启动时补建用量表与配置表，升到 schema 5 后照常记账', async t => {
  const first = await extractionHost(t)
  writeAuxConfig(first.home, { dailyLimit: 3000 })
  const db = database(first.home)
  db.exec(`DROP TABLE aux_usage; DROP TABLE local_config; DROP TABLE extraction_log;
CREATE TABLE extraction_log (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, at TEXT NOT NULL,
  from_seq INTEGER NOT NULL, to_seq INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('done', 'failed', 'skipped')),
  attempt INTEGER NOT NULL, provider TEXT, model TEXT, input_bytes INTEGER, operations INTEGER, error TEXT);
INSERT INTO extraction_log (session_id, at, from_seq, to_seq, status, attempt) VALUES ('old', '2026-12-01T00:00:00.000Z', 0, 4, 'done', 1);`)
  db.prepare("UPDATE meta SET value = '4' WHERE key = 'schema_version'").run()
  await first.dispose()
  closeStore(first.home)
  const host = await extractionHost(t, { home: first.home, usage: { inputTokens: 10, outputTokens: 5 } })
  assert.equal(database(host.home).prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value, String(SCHEMA_VERSION))
  assert.equal(readAuxConfig(host.home).dailyLimit, 100000)
  assert.equal(extractionLog(host.home, 'old').length, 1, '已有的提取记录保留')
  assert.ok(database(host.home).prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'extraction_log_session'").get(), '重建后索引还在')
  host.reply(() => ops())
  const s = fakeSession(host)
  s.turn(PREF)
  await until(() => extractionLog(host.home, s.session.id).length, '升级后的提取记录')
  const [row] = extractionLog(host.home, s.session.id)
  assert.deepEqual(row.usage, parts(10, 0, 5, 0))
  recordUsage(host.home, { kind: 'extraction', usage: { inputTokens: 200000, outputTokens: 0 } })
  s.turn('另外日报里的链接都用完整地址不要用短链接还有周报格式也一样都保持这个习惯以后就一直这样写')
  await until(() => extractionLog(host.home, s.session.id).find(entry => entry.status === 'over_limit'), '升级后的超限记录')
})
