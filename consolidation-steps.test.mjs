// Memory consolidation (ticket 08), the two steps without a model: exact duplicates (normalised
// text, same scope; the earliest or the pinned one stays) and expired temporary items. What either
// step takes out is archived with its reason, where it went and the run; each run leaves a record.
import test from 'node:test'
import assert from 'node:assert/strict'
import { consolidationHost } from './test-support/consolidation-host.mjs'

// Inside the 30 days ADR-0008 keeps unread items for (NOW is 2026-12-04), so only the step under test archives them.
const T0 = '2026-11-20T00:00:00.000Z', T1 = '2026-11-21T00:00:00.000Z'
const NOW = Date.parse('2026-12-04T04:00:00.000Z')

test('精确去重：规范化后相同、范围相同的条目只留最早的一条，其余归档为 exact 并指向保留的那条', async t => {
  const host = await consolidationHost(t, { now: () => NOW })
  const early = host.add('日报只列变化 E1', { source: 'session-sa', at: T0 })
  const late = host.add('日报只列变化。E1', { source: 'session-sb', at: T1 })
  const wide = host.add('日报 只列变化　ｅ１', { at: T1 })
  const different = host.add('周报只列变化 E1', { at: T1 })
  const other = host.add('日报只列变化 E1', { workspace: '/w2', at: T1 })
  const run = await host.consolidate()
  assert.equal((await host.item(early)).status, 'active')
  assert.equal((await host.item(early)).source, 'session-sa', '保留最早的来源')
  assert.equal((await host.item(late)).status, 'archived')
  assert.equal((await host.item(wide)).status, 'archived', '全角、大小写与空白不同也算重复（NFKC、小写）')
  assert.equal((await host.item(different)).status, 'active', '内容不同的不算重复')
  assert.equal((await host.item(other)).status, 'active', '不同范围不合并')
  const archived = await host.archived()
  assert.deepEqual(archived.map(entry => entry.id).sort(), [late, wide].sort())
  const entry = archived.find(row => row.id === late)
  assert.deepEqual([entry.reason, entry.targetId, entry.batchId], ['exact', early, run.id])
  assert.equal(entry.item.content, '日报只列变化。E1', '归档保留原文')
  assert.equal(typeof entry.archivedAt, 'string')
  assert.equal(run.archived.exact, 2)
})

test('精确去重：组里有 pinned 条目时保留 pinned 的那条，pinned 条目从不归档', async t => {
  const host = await consolidationHost(t)
  const auto = host.add('周会纪要发到群里 PN0', { at: T0 })
  const pinned = host.pin('周会纪要，发到群里 PN0')
  const pinned2 = host.pin('周会纪要发到群里。PN0')
  await host.consolidate()
  assert.equal((await host.item(pinned)).status, 'active')
  assert.equal((await host.item(pinned2)).status, 'active')
  assert.equal((await host.item(auto)).status, 'archived')
  const [entry] = await host.archived()
  assert.deepEqual([entry.id, entry.reason], [auto, 'exact'])
  assert.ok([pinned, pinned2].includes(entry.targetId))
})

test('过期归档：expiresAt 已过的临时条目归档为 expired，没有合并去向；未过期的与 pinned 的不动', async t => {
  const host = await consolidationHost(t, { now: () => NOW })
  const gone = host.add('周五前交报销单 X3', { durability: 'temporary', expiresAt: '2026-12-04T03:59:00.000Z' })
  const later = host.add('下周一前交周报 X4', { durability: 'temporary', expiresAt: '2026-12-04T05:00:00.000Z' })
  const pinned = host.pin('临时：本周值班 X5')
  const run = await host.consolidate()
  assert.equal((await host.item(gone)).status, 'archived')
  assert.equal((await host.item(later)).status, 'active', '按插件时钟尚未过期')
  assert.equal((await host.item(pinned)).status, 'active')
  const [entry] = await host.archived()
  assert.deepEqual([entry.id, entry.reason, entry.targetId], [gone, 'expired', null])
  assert.equal(run.archived.expired, 1)
})

test('运行记录：开始与结束时间、手动触发、状态、检查条数、四类归档条数、四项用量、错误信息', async t => {
  const host = await consolidationHost(t, { now: () => NOW })
  host.add('日报只列变化 R1', { at: T0 })
  host.add('日报只列变化。R1', { at: T1 })
  host.add('周五前交报销单 R2', { durability: 'temporary', expiresAt: '2026-12-01T00:00:00.000Z' })
  const run = await host.consolidate()
  assert.deepEqual(run, {
    id: run.id, trigger: 'manual', status: 'done', startedAt: new Date(NOW).toISOString(), endedAt: new Date(NOW).toISOString(),
    checked: 3, archived: { exact: 1, expired: 1, similarity: 0, llm: 0, unused: 0, overflow: 0 }, purged: 0, filed: 1, rebuild: null,
    // The one request is the filing of the item left in the inbox (归入领域), at the host's default usage.
    usage: { promptTokensNoCache: 10, promptTokensCached: 0, completionTokens: 5, reasoningTokens: 0 }, error: null,
  })
  assert.equal(host.requests().length, 0, '没有相似的候选时不发相似合并请求')
  const second = await host.consolidate()
  assert.deepEqual((await host.runs()).map(entry => entry.id), [second.id, run.id], '新的在前')
})

test('已归档的条目不能经 PATCH 改动或改回生效，只能在已归档视图恢复：返回 409，什么都不写', async t => {
  const host = await consolidationHost(t)
  host.add('日报只列变化 Q1', { at: T0 })
  const late = host.add('日报只列变化。Q1', { at: T1 })
  await host.consolidate()
  const [entry] = await host.archived()
  // Archiving moved the version one past the item as archived.
  for (const version of [entry.item.version + 1, entry.item.version]) {
    for (const change of [{ status: 'active' }, { content: '日报只列变化 Q2' }]) {
      const refused = await host.call(`/product/memory/items/${late}`, 'PATCH', { ...change, version })
      assert.equal(refused.status, 409, JSON.stringify({ change, version }))
      assert.match(refused.data.error, /已归档/)
    }
  }
  assert.ok(!(await host.call('/product/memory/items')).data.items.some(item => item.id === late))
  assert.deepEqual((await host.archived()).map(row => [row.id, row.item.content]), [[late, '日报只列变化。Q1']])
  assert.equal((await host.call(`/product/memory/archived/${late}/restore`, 'POST')).status, 200)
})

test('已归档的条目不再出现在设置页列表和检索中', async t => {
  const host = await consolidationHost(t)
  host.add('日报只列变化 L1', { at: T0 })
  const late = host.add('日报只列变化。L1', { at: T1 })
  await host.consolidate()
  const listed = (await host.call('/product/memory/items')).data.items.map(entry => entry.id)
  assert.ok(!listed.includes(late))
  const found = (await host.call('/product/memory/items?q=' + encodeURIComponent('日报 L1'))).data.items.map(entry => entry.id)
  assert.ok(!found.includes(late))
})
