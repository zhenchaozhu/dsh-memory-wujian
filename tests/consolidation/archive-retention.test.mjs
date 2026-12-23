// Archive retention (ticket 12): an archived item is kept 30 days from when it was archived; every
// run, right after step 2 and whatever the window, deletes the ones past it (archive row, memories
// row) in one transaction. Inside the period an archived item reaches no
// model request and no memory tool search; the archived list gives each one's deletion time.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import * as plugin from '../../index.mjs'
import { consolidationHost } from '../support/consolidation-host.mjs'
import { fakeSession, until, visibleMemory } from '../support/extraction-host.mjs'
import { database, transaction } from '../../store/db.mjs'
import { archiveRows } from '../../store/consolidation.mjs'
import { corePreferences } from '../../store/injection.mjs'

const DAY = 864e5
const NOW = Date.parse('2026-12-04T04:00:00.000Z')
const ago = days => new Date(NOW - days * DAY).toISOString()
const exec = (id, cwd = '/w1') => ({ callId: 'c', name: 'memory', agent: { session: { id, header: { cwd } } }, signal: new AbortController().signal })
const count = (text, marker) => text.split(marker).length - 1

/** Items archived by a first run as expired, then dated `days` ago (a fixture: no interface sets the time). */
async function archivedAgo(host, entries) {
  const ids = entries.map(([content]) => host.add(content, { durability: 'temporary', expiresAt: ago(1) }))
  await host.consolidate()
  const db = database(host.home)
  entries.forEach(([, days], i) => {
    db.prepare('UPDATE archive SET archived_at = ? WHERE memory_id = ?').run(ago(days), ids[i])
  })
  return ids
}
const stored = (host, id) => {
  const db = database(host.home), has = sql => !!db.prepare(sql).get(id)
  return { row: has('SELECT 1 FROM memories WHERE id = ?'), archive: has('SELECT 1 FROM archive WHERE memory_id = ?') }
}
const ALL = { row: true, archive: true }, NONE = { row: false, archive: false }

test('归档 31 天前的条目整理后从已归档列表、记忆搜索中消失且恢复返回 404；23 天前的保留，到期时间为 7 天后', async t => {
  const host = await consolidationHost(t, { now: () => NOW })
  const [old, recent] = await archivedAgo(host, [['周五前交报销单 RT31', 31], ['下周一前交周报 RT23', 23]])
  assert.deepEqual([stored(host, old), stored(host, recent)], [ALL, ALL])
  const run = await host.consolidate()
  assert.equal(run.purged, 1, '整理记录写明清理条数')
  assert.deepEqual(run.archived, { exact: 0, expired: 0, similarity: 0, llm: 0, unused: 0, overflow: 0 }, '清理不算归档')
  const archived = await host.archived()
  assert.deepEqual(archived.map(entry => entry.id), [recent])
  assert.equal(archived[0].deleteAt, new Date(NOW + 7 * DAY).toISOString(), '到期时间 = 归档时间 + 30 天')
  assert.deepEqual(stored(host, old), NONE, '记录与记忆行都删除')
  assert.deepEqual(stored(host, recent), ALL)
  const search = async q => (await host.call('/product/memory/items?q=' + encodeURIComponent(q))).data.items.map(item => item.id)
  assert.ok(!(await search('报销单 RT31')).includes(old))
  assert.equal((await host.call(`/product/memory/archived/${old}/restore`, 'POST')).status, 404)
  const restored = await host.call(`/product/memory/archived/${recent}/restore`, 'POST')
  assert.equal(restored.status, 200)
  assert.equal(restored.data.item.status, 'active')
  const listed = await host.item(recent)
  assert.deepEqual([listed.status, listed.expired, listed.expiresAt], ['disabled', true, ago(1)])
})

test('清理不受整理时段约束、不调模型；已恢复的条目即使归档时间早于 30 天也不删除', async t => {
  // An automatic run (new-item threshold) outside the window: the model steps are skipped, the cleanup runs.
  const host = await consolidationHost(t, { now: () => NOW,
    consolidation: { window: { start: '00:00', end: '00:00', weekends: false }, newItems: 3, checkMs: 20, scheduleHour: 24 } })
  const [gone, back] = await archivedAgo(host, [['周五前交报销单 RW1', 40], ['周五前交发票 RW2', 40]])
  assert.equal((await host.call(`/product/memory/archived/${back}/restore`, 'POST')).status, 200)
  for (const text of ['汇报一律用列表 RW3', '提交前先跑测试 RW4', '日志不打印凭据 RW5']) host.add(text)
  const run = await until(async () => (await host.runs()).find(entry => entry.trigger === 'threshold' && entry.status !== 'running'), '自动整理结束')
  assert.equal(run.status, 'skipped', '不在整理时段')
  assert.equal(run.purged, 1)
  assert.deepEqual(stored(host, gone), NONE)
  const exported = (await host.call('/product/memory/export')).data.items.find(item => item.content === '周五前交发票 RW2')
  assert.equal(exported.status, 'active', '已恢复的条目不受影响')
  const listed = await host.item(back)
  assert.deepEqual([listed.status, listed.expired], ['disabled', true])
  assert.equal(stored(host, back).row, true)
  assert.equal(host.requests().length, 0)
})

test('保留期可经 config.consolidation.archiveRetentionDays 覆盖，到期时间随之计算', async t => {
  const host = await consolidationHost(t, { now: () => NOW, consolidation: { archiveRetentionDays: 10 } })
  const [old, recent] = await archivedAgo(host, [['周五前交报销单 RC11', 11], ['周五前交发票 RC9', 9]])
  const run = await host.consolidate()
  assert.equal(run.purged, 1)
  assert.deepEqual(stored(host, old), NONE)
  const [entry] = await host.archived()
  assert.deepEqual([entry.id, entry.deleteAt], [recent, new Date(NOW + DAY).toISOString()])
})

// Everything of memory a session can get (ADR-0006): its system prompt section and every file it can read.
const brought = (host, _text, id = 'reader') => visibleMemory(host, { id, cwd: '/w1' })

test('保留期内的归档条目（带随机标记）在带入、提取请求、整理请求与记忆工具搜索结果中出现 0 次；恢复后重新带入', async t => {
  const host = await consolidationHost(t, { now: () => NOW })
  const mark = 'mk' + randomUUID().replaceAll('-', '').slice(0, 12)
  // A permanent item, archived as the topic step would (store/consolidation.mjs archiveRows), 10 days ago.
  // Type reference: restored (pinned) it joins the working set rather than the core preferences.
  const kept = host.add(`日报只列变化 ${mark}`, { type: 'reference' }), db = database(host.home)
  transaction(db, () => archiveRows(db, [db.prepare('SELECT * FROM memories WHERE id = ?').get(kept)], { reason: 'llm', batchId: 0, at: new Date(ago(10)) }))
  plugin.writePolicy(host.home, 'reader', true, '/w1')
  plugin.writePolicy(host.home, 'writer', true, '/w1')
  // Active neighbours: the extraction's related items and a consolidation group both have something to send.
  host.add('日报只列出变化就好 NB1')
  host.add('日报只列出变化就好 NB2')
  const search = await host.tools.get('memory').execute({ action: 'search', query: '日报 只列 变化' }, exec('reader'))
  assert.ok(search.files.length, '搜索命中了启用中的条目所在的文件')
  assert.equal(count(JSON.stringify(search), mark), 0, '记忆工具搜索')
  assert.equal(count(await brought(host, '日报 只列 变化'), mark), 0, '带入')
  assert.equal(count(JSON.stringify(corePreferences(host.home)), mark), 0, '核心偏好')
  fakeSession(host, { id: 'writer' }).turn('以后日报都别写总结了，只列今天具体有哪些变化就行，这个习惯一直保持下去，谢谢')
  await until(() => host.calls.some(call => call.purpose !== 'memory-consolidation'), '提取请求')
  await host.consolidate()
  assert.ok(host.requests().length, '发出了整理请求')
  const sent = JSON.stringify(host.calls.map(call => ({ system: call.system, messages: call.messages })))
  assert.equal(count(sent, mark), 0, '模型请求')
  assert.equal((await host.call(`/product/memory/archived/${kept}/restore`, 'POST')).status, 200)
  assert.equal(count(await brought(host, '日报 只列 变化', 'reader-2'), mark), 1, '恢复后重新带入')
})

test('清理中途开始新回合：清理照常整体提交，随后暂停，不发整理请求，没有半删的条目', async t => {
  const host = await consolidationHost(t, { now: () => NOW })
  const ids = await archivedAgo(host, [['周五前交报销单 RP1', 31], ['周五前交发票 RP2', 45]])
  host.add('周报用表格列出改动 RPA')
  host.add('周报请用表格列出改动 RPB')
  const db = database(host.home), s = fakeSession(host)
  let started = false
  db.function('turn_starts_now', () => { if (!started) { started = true; s.append('turn/start', { turn: 1 }) } return 0 })
  db.exec('CREATE TEMP TRIGGER retention_turn BEFORE DELETE ON memories BEGIN SELECT turn_starts_now(); END')
  t.after(() => { try { db.exec('DROP TRIGGER IF EXISTS temp.retention_turn') } catch {} })
  const run = await host.consolidate()
  db.exec('DROP TRIGGER temp.retention_turn')
  assert.ok(started, '回合在清理事务中开始')
  assert.deepEqual([run.status, run.purged], ['paused', 2])
  for (const id of ids) assert.deepEqual(stored(host, id), NONE)
  assert.equal(host.requests().length, 0, '暂停后不再发整理请求')
})

test('清理中途出错：整个清理回滚，到期条目的记录、记忆行都还在，下次整理再删', async t => {
  const host = await consolidationHost(t, { now: () => NOW })
  const ids = await archivedAgo(host, [['周五前交报销单 RF1', 31], ['周五前交发票 RF2', 45]])
  const db = database(host.home)
  db.exec(`CREATE TEMP TRIGGER retention_fail BEFORE DELETE ON memories WHEN old.id = '${ids[1]}' BEGIN SELECT RAISE(ABORT, 'interrupted'); END`)
  t.after(() => { try { db.exec('DROP TRIGGER IF EXISTS temp.retention_fail') } catch {} })
  const run = await host.consolidate()
  db.exec('DROP TRIGGER temp.retention_fail')
  assert.equal(run.status, 'failed')
  for (const id of ids) assert.deepEqual(stored(host, id), ALL)
  assert.deepEqual((await host.archived()).map(entry => entry.id).sort(), [...ids].sort())
  const next = await host.consolidate()
  assert.equal(next.purged, 2)
  for (const id of ids) assert.deepEqual(stored(host, id), NONE)
})
