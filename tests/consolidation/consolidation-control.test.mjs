// Memory consolidation (ticket 08): how a run is bounded. A turn starting pauses it at the next
// safe point (committed steps stay, the uncommitted one changes nothing); a run stops asking the
// model at 50 000 tokens; without a model route or over the daily limit only the first two steps
// run; one run at a time; a Host stop or exit never leaves a run recorded as running.
import test from 'node:test'
import assert from 'node:assert/strict'
import { candidateIds, consolidationHost, merges } from '../support/consolidation-host.mjs'
import { fakeSession, until } from '../support/extraction-host.mjs'
import { closeStore, database } from '../../store/db.mjs'
import { recordUsage } from '../../store/usage.mjs'

const NOW = Date.parse('2026-12-04T04:00:00.000Z')
const wait = ms => new Promise(done => setTimeout(done, ms))
const PAIRS = [['周报用表格列出改动 SIMA', '周报请用表格列出改动 SIMB'], ['汇报材料一律用列表 TYA', '汇报材料一律用列表 TYB'],
  ['周会纪要一律发到群里 PN1', '周会纪要一律发到群里 PN2']]
const mergeAll = call => merges([{ from: candidateIds(call), content: `合并：${candidateIds(call).join(',')}`, type: 'feedback', durability: 'permanent' }])
/** Answers held until `release()`; `seen` resolves on the first request. */
function held() {
  let release, seen
  const gate = new Promise(done => { release = done }), first = new Promise(done => { seen = done })
  return { gate, first, release: () => release(), answer: call => { seen(); return gate.then(() => mergeAll(call)) } }
}

function seed(host) {
  const dup = [host.add('日报只列变化 E1', { at: '2026-11-01T00:00:00.000Z' }), host.add('日报只列变化。E1', { at: '2026-11-02T00:00:00.000Z' })]
  const x3 = host.add('周五前交报销单 X3', { durability: 'temporary', expiresAt: '2026-12-01T00:00:00.000Z' })
  const pairs = PAIRS.map(pair => pair.map(text => host.add(text)))
  return { dup, x3, pairs }
}

test('整理中开始新回合：暂停在下一个安全点，回合期间不再发整理请求；已提交的前两步生效，相似合并不改变任何条目', async t => {
  const host = await consolidationHost(t, { now: () => NOW })
  const { dup, x3, pairs } = seed(host), hold = held()
  host.answer(hold.answer)
  const started = await host.call('/product/memory/consolidation', 'POST')
  await hold.first
  const s = fakeSession(host)
  s.append('turn/start', { turn: 1 })
  hold.release()
  const run = await until(async () => (await host.runs()).find(entry => entry.id === started.data.id && entry.status !== 'running'), '整理暂停')
  assert.equal(run.status, 'paused')
  assert.equal(host.requests().length, 1, '回合开始后不再发整理请求')
  assert.deepEqual([(await host.item(dup[1])).status, (await host.item(x3)).status], ['archived', 'archived'], '前两步已提交')
  for (const id of pairs.flat()) assert.equal((await host.item(id)).status, 'active', '未提交的相似合并不改变条目')
  assert.deepEqual([run.archived.exact, run.archived.expired, run.archived.similarity], [1, 1, 0])
  s.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  await wait(100)
  assert.equal((await host.runs()).length, 1, '暂停后不自动继续')
  host.answer(mergeAll)
  const next = await host.consolidate()
  assert.equal(next.status, 'done')
  assert.equal(next.archived.similarity, 6, '下次整理从上次完成之后处理，包括暂停留下的部分')
})

test('相似合并中第一组的答复已收到、发第二组请求前回合开始：第一组照常提交，第二组不动，前两步生效，记为暂停', async t => {
  const host = await consolidationHost(t, { now: () => NOW })
  const { dup, x3, pairs } = seed(host), s = fakeSession(host)
  // The turn starts once the first answer is in, before the run's next request.
  host.answer(call => { setImmediate(() => s.append('turn/start', { turn: 1 })); return mergeAll(call) })
  const run = await host.consolidate()
  assert.equal(run.status, 'paused')
  assert.equal(host.requests().length, 1, '回合开始后不再发新请求')
  for (const id of pairs[0]) assert.equal((await host.item(id)).status, 'archived', '第一组已合并')
  for (const id of pairs.slice(1).flat()) assert.equal((await host.item(id)).status, 'active', '第二组没动')
  assert.deepEqual([(await host.item(dup[1])).status, (await host.item(x3)).status], ['archived', 'archived'], '前两步已提交')
  assert.deepEqual([run.archived.exact, run.archived.expired, run.archived.similarity], [1, 1, 2])
})

test('单次整理用量达到 5 万 token 后不再发请求：已完成的合并提交，余下的留到下次；判为不合并的组下次不再发送', async t => {
  const host = await consolidationHost(t, { usage: { inputTokens: 29000, outputTokens: 1000 } })
  const pairs = PAIRS.map(pair => pair.map(text => host.add(text)))
  host.answer(call => candidateIds(call).includes(pairs[0][0]) ? merges([]) : mergeAll(call))
  const run = await host.consolidate()
  assert.equal(host.requests().length, 2)
  assert.equal(run.usage.promptTokensNoCache + run.usage.completionTokens, 60000)
  assert.equal(run.archived.similarity, 2)
  assert.equal(run.status, 'paused')
  assert.match(run.error, /50000/)
  const status = async pair => Promise.all(pair.map(async id => (await host.item(id)).status))
  assert.deepEqual(await status(pairs[2]), ['active', 'active'], '排在后面的一组没轮到')
  const next = await host.consolidate()
  assert.deepEqual(host.requests().slice(2).map(call => candidateIds(call).sort()), [[...pairs[2]].sort()], '只发上次没轮到的组')
  assert.equal(next.archived.similarity, 2, '下次整理继续处理')
  assert.deepEqual(await status(pairs[2]), ['archived', 'archived'])
  assert.deepEqual(await status(pairs[0]), ['active', 'active'])
})

test('插件状态描述返回整理能否调用模型：没有路由、超过每日上限时不能并写明原因；整理时段不影响', async t => {
  const host = await consolidationHost(t, { route: false, now: () => NOW, consolidation: { window: { start: '00:00', end: '00:00', weekends: false } } })
  const status = async () => (await host.call('/product/memory-plugin/status')).data.consolidation
  assert.deepEqual(await status(), { canUseModel: false, reason: '没有可用的模型路由' })
  assert.equal((await host.call('/product/memory/settings', 'PUT', { provider: 'loop', model: 'aux-model' })).status, 200)
  assert.deepEqual(await status(), { canUseModel: true })
  recordUsage(host.home, { kind: 'extraction', usage: { inputTokens: 100001 } }, new Date(NOW))
  assert.deepEqual(await status(), { canUseModel: false, reason: '已达每日上限' })
})

test('没有可用的模型路由时只执行精确去重和过期归档，记录写明原因', async t => {
  const host = await consolidationHost(t, { route: false, now: () => NOW })
  const { dup, x3, pairs } = seed(host)
  const run = await host.consolidate()
  assert.equal(host.calls.length, 0, '没有任何模型请求')
  assert.deepEqual([(await host.item(dup[1])).status, (await host.item(x3)).status], ['archived', 'archived'])
  for (const id of pairs.flat()) assert.equal((await host.item(id)).status, 'active')
  assert.equal(run.status, 'skipped')
  assert.match(run.error, /没有可用的模型路由/)
})

test('当天辅助用量已超过每日上限时不发整理请求，只执行前两步，记录写明已达每日上限', async t => {
  const host = await consolidationHost(t, { now: () => NOW })
  recordUsage(host.home, { kind: 'extraction', usage: { inputTokens: 100001 } }, new Date(NOW))
  const { dup, pairs } = seed(host)
  const run = await host.consolidate()
  assert.equal(host.requests().length, 0)
  assert.equal((await host.item(dup[1])).status, 'archived')
  for (const id of pairs.flat()) assert.equal((await host.item(id)).status, 'active')
  assert.equal(run.status, 'skipped')
  assert.match(run.error, /已达每日上限/)
})

test('同一账号同时只运行一次整理：运行中再次手动触发返回 409，记录的运行区间不重叠', async t => {
  const host = await consolidationHost(t)
  host.add(PAIRS[0][0]); host.add(PAIRS[0][1])
  const hold = held()
  host.answer(hold.answer)
  const first = await host.call('/product/memory/consolidation', 'POST')
  assert.equal(first.status, 202)
  await hold.first
  const second = await host.call('/product/memory/consolidation', 'POST')
  assert.equal(second.status, 409)
  hold.release()
  await until(async () => (await host.runs()).every(run => run.status !== 'running'), '第一次结束')
  host.answer(mergeAll)
  await host.consolidate()
  const [later, earlier] = await host.runs()
  assert.ok(earlier.endedAt <= later.startedAt, `${earlier.endedAt} / ${later.startedAt}`)
})

test('Host 停止时运行中的整理停下并记为暂停；上次未正常结束的运行在启动时记为失败', async t => {
  const first = await consolidationHost(t)
  first.add(PAIRS[0][0]); first.add(PAIRS[0][1])
  const hold = held()
  first.answer(hold.answer)
  const started = await first.call('/product/memory/consolidation', 'POST')
  await hold.first
  const stopping = first.dispose()
  hold.release()
  await stopping
  closeStore(first.home)
  const host = await consolidationHost(t, { home: first.home })
  const [run] = await host.runs()
  assert.deepEqual([run.id, run.status], [started.data.id, 'paused'])
  // A Host that exited without stopping (no interface can do that in-process): its run is left running.
  database(host.home).prepare("INSERT INTO consolidation_runs (trigger, status, started_at) VALUES ('idle', 'running', '2026-12-01T00:00:00.000Z')").run()
  await host.dispose()
  closeStore(host.home)
  const again = await consolidationHost(t, { home: first.home })
  const [left] = await again.runs()
  assert.equal(left.status, 'failed')
  assert.match(left.error, /没有正常结束/)
})
