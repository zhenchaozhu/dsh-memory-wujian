// Memory consolidation (ticket 08), the two steps that ask the model: similar items (query-term
// overlap within one scope and type) and topics of more than five items. The model answers in the
// Q-10 format; an answer that breaks it leaves its group as it was. Restoring an archived item.
import test from 'node:test'
import assert from 'node:assert/strict'
import { candidateIds, consolidationHost, inputOf, merges } from './test-support/consolidation-host.mjs'
import { closeStore, database } from './store/db.mjs'

const NOW = Date.parse('2026-12-04T04:00:00.000Z')
const S1 = '周报用表格列出改动 SIMA', S2 = '周报请用表格列出改动 SIMB'
const mergeOf = (from, content, extra = {}) => ({ from, content, type: 'feedback', durability: 'permanent', ...extra })

test('相似合并：同一范围同一类型、词重叠够高的两条交给模型；判为同一事实时写一条整理后的新条目，原条目归档为 similarity 并指向它', async t => {
  const host = await consolidationHost(t)
  const a = host.add(S1), b = host.add(S2), other = host.add('日报模板放在共享盘 OTH1', { type: 'reference' })
  host.answer(call => merges([mergeOf(candidateIds(call), '周报用表格列出改动 SIMA SIMB')]))
  const run = await host.consolidate()
  const [request] = host.requests()
  assert.deepEqual(candidateIds(request).sort(), [a, b].sort(), '一组只含相似的候选')
  assert.ok(!inputOf(request).includes('OTH1'))
  const archived = await host.archived()
  assert.deepEqual(archived.map(entry => entry.id).sort(), [a, b].sort())
  const target = archived[0].targetId
  assert.ok(archived.every(entry => entry.reason === 'similarity' && entry.targetId === target && entry.batchId === run.id))
  const merged = (await host.item(target))
  assert.deepEqual([merged.content, merged.status, merged.pinned, merged.origin, merged.workspace], ['周报用表格列出改动 SIMA SIMB', 'active', false, 'consolidated', null])
  assert.equal((await host.item(other)).status, 'active')
  assert.equal(run.archived.similarity, 2)
  assert.equal(run.status, 'done')
})

test('相似合并：不同工作区或不同类型的相近条目不成为候选；与 pinned 条目相近的条目也不交给模型', async t => {
  const host = await consolidationHost(t)
  const wa = host.add(S1, { workspace: '/w1' }), wb = host.add(S2, { workspace: '/w2' })
  host.add('汇报材料一律用列表 TYA', { type: 'feedback' }); host.add('汇报材料一律用列表 TYB', { type: 'project' })
  const pinned = host.pin('周会纪要一律发到群里 PN1'), near = host.add('周会纪要一律发到群里 PN2')
  await host.consolidate()
  assert.equal(host.requests().length, 0)
  for (const id of [wa, wb, pinned, near]) assert.equal((await host.item(id)).status, 'active')
  assert.equal((await host.item(pinned)).content, '周会纪要一律发到群里 PN1')
})

test('请求：固定指令在开头，只列候选不带会话内容；关闭思考、输出上限 1000；每次请求的用量计入辅助用量并合计到运行记录', async t => {
  const host = await consolidationHost(t, { models: { 'aux-model': { reasoning: { efforts: [{ id: 'high' }, { id: 'off' }] } } },
    usage: { inputTokens: 300, cacheReadTokens: 100, outputTokens: 40, reasoningTokens: 0 } })
  host.add(S1); host.add(S2)
  const run = await host.consolidate()
  const [request] = host.requests()
  assert.equal(request.prepared.reasoningEffort, 'off')
  assert.equal(request.prepared.maxTokens, 1000)
  assert.equal(request.sessionId, undefined, '整理不属于任何会话')
  assert.match(request.system, /整理/)
  assert.match(request.system, /"merges"/)
  assert.match(inputOf(request), /^任务：相似合并/)
  // Two requests this run: the similar-merge group and the filing of the inbox (归入领域), each 300/100/40.
  assert.equal(host.calls.filter(call => call.purpose === 'memory-filing').length, 1)
  assert.deepEqual(run.usage, { promptTokensNoCache: 600, promptTokensCached: 200, completionTokens: 80, reasoningTokens: 0 })
  const { usage } = (await host.call('/product/memory/settings')).data
  assert.deepEqual(usage.today, { promptTokensNoCache: 600, promptTokensCached: 200, completionTokens: 80, reasoningTokens: 0, total: 880 }, '计入当天的辅助用量')
})

test('模型回复不合格时整组不动，记录失败与原因；下一次整理仍处理这一组', async t => {
  const host = await consolidationHost(t)
  const a = host.add(S1), b = host.add(S2), pinned = host.pin('周报不要写总结 PNX')
  const bad = [
    () => '不是 JSON',
    () => JSON.stringify({ merge: [] }),
    call => merges([mergeOf([...candidateIds(call), 'not-a-candidate'], '合并')]),
    call => merges([mergeOf([...candidateIds(call), pinned], '合并')]),
    call => merges([mergeOf(candidateIds(call).slice(0, 1), '只有一条')]),
    call => merges([mergeOf(candidateIds(call), 'x'.repeat(501))]),
    call => merges([mergeOf(candidateIds(call), '合并', { durability: 'temporary' })]),
    call => merges([mergeOf(candidateIds(call), '合并', { type: 'other' })]),
    call => merges([], [candidateIds(call)[0]]),
  ]
  for (const answer of bad) {
    host.answer(answer)
    const run = await host.consolidate()
    assert.equal(run.status, 'failed', String(answer))
    assert.match(run.error, /相似合并/)
    assert.deepEqual([(await host.item(a)).status, (await host.item(b)).status, (await host.item(pinned)).status], ['active', 'active', 'active'], String(answer))
  }
  assert.equal(host.requests().length, bad.length, '失败后下一次整理重试这一组')
  assert.deepEqual(await host.archived(), [])
})

test('整理请求失败（HTTP 500）时条目保持原样，记录失败状态和错误；提供方已计费的用量照常入账', async t => {
  const host = await consolidationHost(t)
  const a = host.add(S1), b = host.add(S2)
  host.answer(() => ({ usage: { inputTokens: 70, outputTokens: 3 }, finish: { kind: 'error', failure: { status: 500, message: 'upstream' } } }))
  const run = await host.consolidate()
  assert.equal(run.status, 'failed')
  assert.match(run.error, /http_500/)
  assert.deepEqual([(await host.item(a)).status, (await host.item(b)).status], ['active', 'active'])
  // 70 billed for the failed request, 10 for the filing request (the host's default usage).
  assert.equal(run.usage.promptTokensNoCache, 80)
})

test('恢复：条目回到 active、标为 pinned、版本加一，不再在已归档中；合并后的条目保留；再次整理不改动它', async t => {
  const host = await consolidationHost(t)
  const a = host.add(S1), b = host.add(S2)
  host.answer(call => merges([mergeOf(candidateIds(call), '周报用表格列出改动 SIMA SIMB')]))
  await host.consolidate()
  const before = (await host.item(a)), target = (await host.archived())[0].targetId
  const restored = await host.call(`/product/memory/archived/${a}/restore`, 'POST')
  assert.equal(restored.status, 200)
  assert.deepEqual([restored.data.item.id, restored.data.item.status, restored.data.item.pinned, restored.data.item.version], [a, 'active', true, before.version + 2], '已归档里是归档前的条目：归档时版本加一，恢复时再加一')
  assert.deepEqual((await host.archived()).map(entry => entry.id), [b])
  assert.equal((await host.item(target)).status, 'active', '合并后的条目保留')
  assert.equal((await host.call(`/product/memory/archived/${a}/restore`, 'POST')).status, 404)
  assert.equal((await host.call('/product/memory/archived/missing/restore', 'POST')).status, 404)
  const calls = host.requests().length
  await host.consolidate()
  assert.equal(host.requests().length, calls, '恢复的条目是 pinned，不再交给模型')
  assert.deepEqual([(await host.item(a)).status, (await host.item(a)).content], ['active', S1])
})

test('条目总数没有上限：已有 500 条时照常恢复已归档的条目（首版的 500 条上限已去掉）', async t => {
  const host = await consolidationHost(t)
  const a = host.add(S1), b = host.add(S2)
  host.answer(call => merges([mergeOf(candidateIds(call), '周报用表格列出改动 SIMA SIMB')]))
  await host.consolidate()
  const full = await host.call('/product/memory/import', 'POST', { items: Array.from({ length: 498 }, (_, i) => ({ text: '满额条目 ' + i })) })
  assert.equal(full.status, 200, JSON.stringify(full.data))
  assert.equal((await host.call('/product/memory/items')).data.items.length, 499, '合并后的一条与导入的 498 条')
  for (const id of [a, b]) {
    const restored = await host.call(`/product/memory/archived/${id}/restore`, 'POST')
    assert.equal(restored.status, 200, JSON.stringify(restored.data))
  }
  assert.equal((await host.call('/product/memory/items')).data.items.length, 501)
})

test('忘记一条已归档的条目时，归档里的原文快照一并物理删除', async t => {
  const host = await consolidationHost(t)
  host.add('日报只列变化 FG1', { at: '2026-11-01T00:00:00.000Z' })
  const late = host.add('日报只列变化。FG1', { at: '2026-11-02T00:00:00.000Z' })
  await host.consolidate()
  // The archived list shows the item as it was archived; archiving moved its version, so the page's
  // first try conflicts and the retry takes the version the conflict reports.
  const conflict = await host.call(`/product/memory/items/${late}?version=${(await host.item(late)).version}`, 'DELETE')
  assert.equal(conflict.status, 409)
  assert.equal((await host.call(`/product/memory/items/${late}?version=${conflict.data.version}`, 'DELETE')).status, 200)
  // A forget deletes the text physically (spec 归档与恢复): the archived list no longer has it, and it cannot be restored.
  assert.ok(!JSON.stringify(await host.archived()).includes('FG1'), '已归档里不留原文')
  assert.equal(await host.item(late), undefined)
  assert.equal((await host.call(`/product/memory/archived/${late}/restore`, 'POST')).status, 404)
})

test('只处理上次完成的整理之后新增或改动的条目：没有变化时不再发请求，新增一条相似条目后再次处理', async t => {
  const host = await consolidationHost(t)
  host.add(S1); host.add(S2)
  await host.consolidate()
  await host.consolidate()
  assert.equal(host.requests().length, 1, '模型判定不合并、整理完成后，同一组不再发送')
  const c = host.add('周报要用表格列出改动 SIMC')
  await host.consolidate()
  assert.equal(host.requests().length, 2)
  assert.ok(candidateIds(host.requests()[1]).includes(c))
})

test('模型判为不合并的组，下次整理不再发送，组里加进新条目后才再发送；回复不合格的组下次重试', async t => {
  const host = await consolidationHost(t)
  const kept = [host.add(S1), host.add(S2)]
  const bad = [host.add('汇报材料一律用列表 TYA', { type: 'project' }), host.add('汇报材料一律用列表 TYB', { type: 'project' })]
  host.answer(call => candidateIds(call).includes(kept[0]) ? merges([]) : '不是 JSON')
  assert.equal((await host.consolidate()).status, 'failed')
  assert.equal(host.requests().length, 2)
  await host.consolidate()
  assert.deepEqual(host.requests().slice(2).map(call => candidateIds(call).sort()), [[...bad].sort()], '判为不合并的组不再发送')
  const c = host.add('周报要用表格列出改动 SIMC')
  await host.consolidate()
  const third = host.requests().slice(3).map(call => candidateIds(call).sort())
  assert.ok(third.some(ids => ids.includes(c) && kept.every(id => ids.includes(id))), JSON.stringify(third))
})


test('schema 5 的账号启动时补建归档表、整理记录表与条目的 consolidated_at，不重建提取日志', async t => {
  const first = await consolidationHost(t)
  // This test is about the tables a start creates, so it sets up and reads them directly.
  const db = database(first.home)
  db.exec('ALTER TABLE memories DROP COLUMN consolidated_at')
  db.exec("DROP TABLE archive; DROP TABLE consolidation_runs; INSERT INTO extraction_log (session_id, at, from_seq, to_seq, status, attempt, usage_id) VALUES ('old', '2026-12-01T00:00:00.000Z', 0, 4, 'done', 1, 7)")
  db.prepare("UPDATE meta SET value = '5' WHERE key = 'schema_version'").run()
  await first.dispose()
  closeStore(first.home)
  const host = await consolidationHost(t, { home: first.home })
  assert.equal(database(host.home).prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value, '11')
  assert.equal(database(host.home).prepare("SELECT usage_id FROM extraction_log WHERE session_id = 'old'").get().usage_id, 7, '提取日志未重建')
  assert.ok(database(host.home).prepare("SELECT 1 FROM pragma_table_info('memories') WHERE name = 'consolidated_at'").get(), '补建 consolidated_at')
  host.add('日报只列变化 UP1'); host.add('日报只列变化。UP1')
  assert.equal((await host.consolidate()).archived.exact, 1)
  host.add(S1); host.add(S2)
  assert.equal((await host.consolidate()).status, 'done')
  await host.consolidate()
  assert.equal(host.requests().length, 1, '判为不合并的组记下后不再发送')
})
