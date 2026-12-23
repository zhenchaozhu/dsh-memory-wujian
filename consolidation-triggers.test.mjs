// Memory consolidation (ticket 08): what starts a run besides the settings page. Idle (no turn in
// progress for the idle time), new items reaching the threshold since the last run, and the daily
// time (03:00 in the workbench's zone unless the settings page saved another), all three off with
// 自动整理 switched off. Automatic runs ask the model only inside the configured
// window; the default route is the account's latest session route, recorded at each model step.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { candidateIds, consolidationHost, merges } from './test-support/consolidation-host.mjs'
import { fakeSession, until } from './test-support/extraction-host.mjs'
import { writeAuxConfig, writeWorkbenchZone } from './store/config.mjs'

const wait = ms => new Promise(done => setTimeout(done, ms))
const ALWAYS = { start: '00:00', end: '24:00', weekends: true }, NEVER = { start: '00:00', end: '00:00', weekends: false }
const PAIRS = [['周报用表格列出改动 SIMA', '周报请用表格列出改动 SIMB'], ['汇报材料一律用列表 TYA', '汇报材料一律用列表 TYB'],
  ['周会纪要一律发到群里 PN1', '周会纪要一律发到群里 PN2'], ['发版说明写清回滚步骤 RB1', '发版说明要写清回滚步骤 RB2']]
const unrelated = host => host.add(`${randomUUID()}`)
// The daily run kept out of a test about other triggers: no hour of the day reaches 24:00.
const NO_SCHEDULE = { scheduleHour: 24 }

test('新增条目达到 30 条时自动整理一次：29 条不触发；回合进行中先不开始，回合结束后开始', async t => {
  const host = await consolidationHost(t, { consolidation: { checkMs: 20, window: ALWAYS, ...NO_SCHEDULE } })
  for (let i = 0; i < 29; i++) unrelated(host)
  await wait(150)
  assert.deepEqual(await host.runs(), [], '29 条不触发')
  const s = fakeSession(host)
  s.append('turn/start', { turn: 1 })
  unrelated(host)
  await wait(150)
  assert.deepEqual(await host.runs(), [], '回合进行中不开始自动整理')
  s.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const [run] = await until(async () => { const runs = await host.runs(); return runs.length && runs.every(r => r.status !== 'running') && runs }, '阈值整理')
  assert.equal(run.trigger, 'threshold')
  await wait(150)
  assert.equal((await host.runs()).length, 1, '计数从上次整理开始重新算')
})

test('不在整理时段时，自动触发只执行前两步并写明原因；手动触发不受时段限制', async t => {
  const host = await consolidationHost(t, { consolidation: { checkMs: 20, newItems: 4, window: NEVER, ...NO_SCHEDULE } })
  const pair = PAIRS[0].map(text => host.add(text))
  const dup = host.add('日报只列变化 E1'); host.add('日报只列变化。E1')
  const [run] = await until(async () => { const runs = await host.runs(); return runs.length && runs[0].status !== 'running' && runs }, '阈值整理')
  assert.deepEqual([run.trigger, run.status, run.archived.exact], ['threshold', 'skipped', 1])
  assert.match(run.error, /不在整理时段/)
  assert.equal(host.requests().length, 0)
  assert.equal((await host.item(dup)).status, 'active')
  const manual = await host.consolidate()
  assert.equal(manual.status, 'done')
  assert.deepEqual(candidateIds(host.requests()[0]).sort(), [...pair].sort())
})

test('默认时段按工作台时区：工作日 18:00 至次日 9:00 与周末全天', async t => {
  let clock = Date.parse('2026-12-02T12:00:00+08:00')
  const host = await consolidationHost(t, { now: () => clock, consolidation: { checkMs: 20, newItems: 2, ...NO_SCHEDULE } })
  writeWorkbenchZone(host.home, 'Asia/Shanghai')
  const cases = [['2026-12-02T12:00:00+08:00', false], ['2026-12-02T20:00:00+08:00', true], ['2026-12-03T08:30:00+08:00', true],
    ['2026-12-05T12:00:00+08:00', true]]
  for (const [index, [at, inside]] of cases.entries()) {
    clock = Date.parse(at)
    const before = host.requests().length
    const [id] = PAIRS[index].map(text => host.add(text))
    await until(async () => { const runs = await host.runs(); return runs.length === index + 1 && runs[0].status !== 'running' }, `${at} 的整理`)
    const sent = host.requests().slice(before)
    assert.equal(sent.some(call => candidateIds(call).includes(id)), inside, at)
    if (!inside) assert.equal(sent.length, 0, at)
  }
})

test('所有会话都没有进行中的回合并持续空闲时间后自动整理；回合进行中不触发', async t => {
  const host = await consolidationHost(t, { consolidation: { idleMs: 60 } })
  const [first] = await until(async () => { const runs = await host.runs(); return runs.length === 1 && runs[0].status !== 'running' && runs }, '启动后空闲')
  assert.equal(first.trigger, 'idle')
  const s = fakeSession(host)
  s.append('turn/start', { turn: 1 })
  await wait(200)
  assert.equal((await host.runs()).length, 1, '回合进行中不触发')
  s.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const runs = await until(async () => { const list = await host.runs(); return list.length === 2 && list[0].status !== 'running' && list }, '回合结束后空闲')
  assert.equal(runs[0].trigger, 'idle')
  await wait(200)
  assert.equal((await host.runs()).length, 2, '一次空闲只整理一次')
})

test('每日定时：默认工作台时区 03:00 整理一次，当天不再重复，次日再整理', async t => {
  let clock = Date.parse('2026-12-04T02:59:00+08:00')
  const host = await consolidationHost(t, { now: () => clock, consolidation: { checkMs: 20 } })
  writeWorkbenchZone(host.home, 'Asia/Shanghai')
  await wait(100)
  assert.deepEqual(await host.runs(), [])
  clock = Date.parse('2026-12-04T03:00:00+08:00')
  const [run] = await until(async () => { const runs = await host.runs(); return runs.length === 1 && runs[0].status !== 'running' && runs }, '03:00 整理')
  assert.equal(run.trigger, 'schedule')
  clock = Date.parse('2026-12-04T04:00:00+08:00')
  await wait(100)
  assert.equal((await host.runs()).length, 1)
  clock = Date.parse('2026-12-05T03:01:00+08:00')
  await until(async () => (await host.runs()).length === 2, '次日 03:00 整理')
})

test('设置页改每日时间后不重启即生效：到点出现一次 trigger=schedule 的整理，当天不重复；保存的时间优先于启动时传入的小时', async t => {
  let clock = Date.parse('2026-12-04T10:00:00+08:00')
  const host = await consolidationHost(t, { now: () => clock, consolidation: { checkMs: 20, ...NO_SCHEDULE } })
  writeWorkbenchZone(host.home, 'Asia/Shanghai')
  const saved = await host.call('/product/memory/settings', 'PUT', { consolidationTime: '10:01' })
  assert.deepEqual([saved.status, saved.data.consolidationTime, saved.data.autoConsolidation], [200, '10:01', true])
  await wait(100)
  assert.deepEqual(await host.runs(), [], '还没到点')
  clock = Date.parse('2026-12-04T10:01:00+08:00')
  const [run] = await until(async () => { const runs = await host.runs(); return runs.length === 1 && runs[0].status !== 'running' && runs }, '10:01 整理')
  assert.equal(run.trigger, 'schedule')
  clock = Date.parse('2026-12-04T10:30:00+08:00')
  await wait(100)
  assert.equal((await host.runs()).length, 1, '当天不重复')
  // Moved later the same day: the new time has not had its run yet.
  await host.call('/product/memory/settings', 'PUT', { consolidationTime: '11:00' })
  clock = Date.parse('2026-12-04T11:00:00+08:00')
  const runs = await until(async () => { const list = await host.runs(); return list.length === 2 && list[0].status !== 'running' && list }, '改到 11:00 后整理')
  assert.equal(runs[0].trigger, 'schedule')
  clock = Date.parse('2026-12-04T12:00:00+08:00')
  await wait(100)
  assert.equal((await host.runs()).length, 2, '改时间后当天也只整理一次')
})

test('关闭自动整理后空闲、新增条数和每日定时都不发起整理，手动触发照常；重新打开后不重启即恢复定时', async t => {
  const clock = Date.parse('2026-12-04T09:00:00+08:00')
  const host = await consolidationHost(t, { now: () => clock, consolidation: { checkMs: 100, idleMs: 100, newItems: 2, window: ALWAYS } })
  writeWorkbenchZone(host.home, 'Asia/Shanghai')
  const off = await host.call('/product/memory/settings', 'PUT', { autoConsolidation: false })
  assert.deepEqual([off.status, off.data.autoConsolidation], [200, false])
  for (let i = 0; i < 3; i++) unrelated(host)
  await wait(400)
  assert.deepEqual(await host.runs(), [], '空闲超时、条数超过阈值和已过的定时都不整理')
  const manual = await host.consolidate()
  assert.equal(manual.trigger, 'manual')
  await host.call('/product/memory/settings', 'PUT', { autoConsolidation: true })
  const runs = await until(async () => { const list = await host.runs(); return list.length === 2 && list[0].status !== 'running' && list }, '打开后定时整理')
  assert.deepEqual(runs.map(run => run.trigger), ['schedule', 'manual'])
})

test('每日定时：插件在 09:00 启动、当天还没有定时整理过时补上一次，之后的检查不再重复', async t => {
  const clock = Date.parse('2026-12-04T09:00:00+08:00')
  const host = await consolidationHost(t, { now: () => clock, consolidation: { checkMs: 20 } })
  writeWorkbenchZone(host.home, 'Asia/Shanghai')
  const [run] = await until(async () => { const runs = await host.runs(); return runs.length === 1 && runs[0].status !== 'running' && runs }, '当天补上定时整理')
  assert.equal(run.trigger, 'schedule')
  await wait(150)
  assert.equal((await host.runs()).length, 1, '当天不再重复')
})

test('没有专用模型时用账号最近一次可用的会话模型路由（在 agent/pre-step 记下，只存 provider 与 model）；配置专用模型后改用专用模型', async t => {
  const host = await consolidationHost(t, { route: false })
  const session = { id: 'session-route', requestHeader: () => ({ config: { provider: 'loop', model: 'chat-model', apiKey: 'sk-secret' } }) }
  host.ctx.emit('agent/pre-step', { agent: { session } }, async () => ({ kind: 'enter', messages: [] }))
  PAIRS[0].forEach(text => host.add(text))
  host.answer(() => merges([]))
  await host.consolidate()
  const { prepared } = host.requests()[0]
  assert.deepEqual([prepared.provider, prepared.model, prepared.apiKey], ['loop', 'chat-model', undefined], '只用会话路由的 provider 与 model')
  writeAuxConfig(host.home, { provider: 'loop', model: 'aux-model' })
  PAIRS[1].forEach(text => host.add(text))
  await host.consolidate()
  assert.equal(host.requests()[1].prepared.model, 'aux-model')
})

test('会话的第一个回合只有一步时（请求前还没有请求头），回合结束时记下它的模型路由', async t => {
  const host = await consolidationHost(t, { route: false })
  const s = fakeSession(host, { model: 'turn-model' })
  s.turn('你好')
  PAIRS[0].forEach(text => host.add(text))
  await host.consolidate()
  assert.equal(host.requests()[0]?.prepared.model, 'turn-model')
})
