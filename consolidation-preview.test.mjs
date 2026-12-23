// Memory consolidation preview (ticket 10): GET /product/memory/consolidation/preview works out the
// next run's steps 1 and 2 (exact duplicates, expired temporary items) on the current items without
// writing anything; steps 3 and 4 need the model and are only named. A run started right after
// archives exactly what the preview listed; while a run is going the preview answers 409.
import test from 'node:test'
import assert from 'node:assert/strict'
import { candidateIds, consolidationHost, merges } from './test-support/consolidation-host.mjs'
import { until } from './test-support/extraction-host.mjs'
import { database } from './store/db.mjs'

const NOW = Date.parse('2026-12-04T04:00:00.000Z')
// Inside the 30 days ADR-0008 keeps unread items for (NOW is 2026-12-04), so only the step under test archives them.
const T0 = '2026-11-20T00:00:00.000Z', T1 = '2026-11-21T00:00:00.000Z'
const MODEL_STEPS = [{ reason: 'similarity', label: '相似合并', note: '需调用模型，执行时确定' },
  { reason: 'filed', label: '归入领域', note: '需调用模型，执行时确定' }]

/** Every table's rows, in rowid order where there is one: what "nothing written" is checked against. */
function dump(home) {
  const db = database(home)
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
  return Object.fromEntries(tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()]))
}

function seed(host) {
  const early = host.add('日报只列变化 E1', { at: T0 })
  const late = host.add('日报只列变化。E1', { at: T1 })
  const pinned = host.pin('周会纪要，发到群里 PN0')
  const auto = host.add('周会纪要发到群里 PN0', { at: T0 })
  const gone = host.add('周五前交报销单 X3', { durability: 'temporary', expiresAt: '2026-12-04T03:59:00.000Z' })
  const later = host.add('下周一前交周报 X4', { durability: 'temporary', expiresAt: '2026-12-04T05:00:00.000Z' })
  // Similar pairs: a run would ask the model about them, the preview must not.
  const similar = [host.add('周报用表格列出改动 SIMA'), host.add('周报请用表格列出改动 SIMB')]
  return { early, late, pinned, auto, gone, later, similar }
}

const preview = host => host.call('/product/memory/consolidation/preview')

test('预览列出将被精确去重（指向保留的条目）和过期归档的条目，第 3、4 步标注需调用模型；前后所有表不变，不发模型请求、不计用量', async t => {
  const host = await consolidationHost(t, { now: () => NOW })
  const ids = seed(host)
  const before = dump(host.home), calls = host.calls.length
  const usage = (await host.call('/product/memory/settings')).data.usage
  const answer = await preview(host)
  assert.equal(answer.status, 200, JSON.stringify(answer.data))
  const { items, counts, checked, modelSteps } = answer.data
  assert.deepEqual(items.map(entry => [entry.id, entry.reason, entry.targetId]).sort(),
    [[ids.late, 'exact', ids.early], [ids.auto, 'exact', ids.pinned], [ids.gone, 'expired', null]].sort())
  const late = items.find(entry => entry.id === ids.late)
  assert.equal(late.item.content, '日报只列变化。E1')
  assert.deepEqual([late.target.id, late.target.content], [ids.early, '日报只列变化 E1'], '合并去向带保留条目的内容')
  assert.equal(items.find(entry => entry.id === ids.gone).target, null)
  assert.deepEqual(counts, { exact: 2, expired: 1, unused: 0, overflow: 0 })
  assert.equal(checked, 8)
  assert.deepEqual(modelSteps, MODEL_STEPS)
  assert.deepEqual(dump(host.home), before, '预览不写任何表')
  assert.equal(host.calls.length, calls, '预览期间回环模型端没有请求')
  assert.deepEqual((await host.call('/product/memory/settings')).data.usage, usage, '辅助用量不变')
  assert.deepEqual(await host.runs(), [], '不留整理记录')
  assert.deepEqual(await host.archived(), [])
  assert.deepEqual((await preview(host)).data, answer.data, '再次预览结果相同')
})

test('随后手动整理：第 1、2 步实际归档的条目、原因与合并去向和预览一致', async t => {
  const host = await consolidationHost(t, { now: () => NOW })
  seed(host)
  host.answer(() => merges([]))
  const { items, counts } = (await preview(host)).data
  const run = await host.consolidate()
  const archived = (await host.archived()).filter(entry => ['exact', 'expired'].includes(entry.reason))
  const view = list => list.map(entry => [entry.id, entry.reason, entry.targetId, entry.item.content]).sort()
  assert.deepEqual(view(archived), view(items))
  assert.deepEqual([run.archived.exact, run.archived.expired], [counts.exact, counts.expired])
  assert.ok(host.requests().length > 0, '整理本身照常调用模型')
})

test('既重复又已过期的条目只在第 1 步列出一次，与整理时一致；没有可归档的条目时列表为空', async t => {
  const host = await consolidationHost(t, { now: () => NOW })
  const kept = host.add('周五前交报销单 D1', { durability: 'temporary', expiresAt: '2026-12-05T00:00:00.000Z', at: T0 })
  const dup = host.add('周五前交报销单。D1', { durability: 'temporary', expiresAt: '2026-12-01T00:00:00.000Z', at: T1 })
  const { items } = (await preview(host)).data
  assert.deepEqual(items.map(entry => [entry.id, entry.reason, entry.targetId]), [[dup, 'exact', kept]])
  await host.consolidate()
  assert.deepEqual((await host.archived()).map(entry => [entry.id, entry.reason, entry.targetId]), [[dup, 'exact', kept]])
  const empty = (await preview(host)).data
  assert.deepEqual([empty.items, empty.counts], [[], { exact: 0, expired: 0, unused: 0, overflow: 0 }])
})

test('整理运行中预览返回 409，不写入；只支持 GET', async t => {
  const host = await consolidationHost(t, { now: () => NOW })
  host.add('周报用表格列出改动 SIMA'); host.add('周报请用表格列出改动 SIMB')
  let release, seen
  const gate = new Promise(done => { release = done }), first = new Promise(done => { seen = done })
  host.answer(call => { seen(); return gate.then(() => merges([{ from: candidateIds(call), content: '合并', type: 'feedback', durability: 'permanent' }])) })
  const started = await host.call('/product/memory/consolidation', 'POST')
  await first
  try {
    const before = dump(host.home)
    const busy = await preview(host)
    assert.equal(busy.status, 409)
    assert.match(busy.data.error, /整理/)
    assert.deepEqual(dump(host.home), before)
  } finally { release() }
  await until(async () => (await host.runs()).find(run => run.id === started.data.id && run.status !== 'running'), '整理结束')
  assert.equal((await preview(host)).status, 200, '整理结束后可以预览')
  assert.equal((await host.call('/product/memory/consolidation/preview', 'POST')).status, 405)
})
