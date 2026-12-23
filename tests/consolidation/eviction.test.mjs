// ADR-0008: consolidation keeps at most CAP active items and archives the ones not read for 30 days.
// Only the core preferences the system prompt carries are exempt; archived items stay restorable;
// no write is refused for the number of items.
import test from 'node:test'
import assert from 'node:assert/strict'
import { consolidationHost, inputOf } from '../support/consolidation-host.mjs'
import { memoryTool } from '../support/extraction-host.mjs'
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { extractionHost } from '../support/extraction-host.mjs'
import { database } from '../../store/db.mjs'
import { createItem, listItems } from '../../store/memory.mjs'
import { CAP } from '../../consolidation/evict.mjs'

const DAY = 864e5
const NOW = Date.parse('2026-12-04T04:00:00.000Z')
const ago = days => new Date(NOW - days * DAY).toISOString()
// No interface sets when an item was created or last read: a fixture only.
const dated = (host, id, { created, used = null, uses = 0 }) => database(host.home)
  .prepare('UPDATE memories SET created_at = ?, updated_at = ?, last_used_at = ?, use_count = ? WHERE id = ?').run(created, created, used, uses, id)

test('整理时：30 天没读过的（含用户确认过的）归档为长期未用；其余按使用次数和最近使用排序，第 256 名之后归档为超出上限；实际注入的核心偏好全部保留且不占名额', async t => {
  const host = await consolidationHost(t, { now: () => NOW })
  host.file(() => '{"domains":[],"assign":[],"merge":[]}')
  const core = Array.from({ length: 20 }, (_, i) => host.pin(`称呼与风格偏好 C${i}`, { type: 'user' }))
  for (const id of core) dated(host, id, { created: ago(90) })
  const stale = host.add('很久没读的约定 U1', { type: 'reference' }), pinnedStale = host.pin('用户确认过但很久没读 U2', { type: 'reference' })
  dated(host, stale, { created: ago(60), used: ago(31) }); dated(host, pinnedStale, { created: ago(60) })
  const kept = []
  for (let i = 0; i < CAP + 10; i++) {
    // The least used one is user-confirmed: pinned is no exemption from the ranking either.
    const id = i === CAP + 9 ? host.pin(`常用约定 K${i}`, { type: 'reference' }) : host.add(`常用约定 K${i}`, { type: 'reference' })
    dated(host, id, { created: ago(10), used: ago(1), uses: CAP + 10 - i })
    kept.push(id)
  }
  const run = await host.consolidate()
  assert.deepEqual([run.archived.unused, run.archived.overflow], [2, 10])
  const status = Object.fromEntries(listItems(host.home).map(item => [item.id, item.status]))
  assert.ok(core.every(id => status[id] === 'active'), '核心偏好不淘汰')
  assert.deepEqual([status[stale], status[pinnedStale]], ['archived', 'archived'])
  assert.ok(kept.slice(0, CAP).every(id => status[id] === 'active'), '使用次数多的留下')
  assert.ok(kept.slice(CAP).every(id => status[id] === 'archived'), '使用最少的 10 条归档')
  const reasons = Object.fromEntries((await host.archived()).map(entry => [entry.id, entry.reason]))
  assert.deepEqual([reasons[stale], reasons[kept.at(-1)]], ['unused', 'overflow'])
  const active = listItems(host.home).filter(item => item.status === 'active')
  assert.equal(active.length, CAP + core.length, '非核心的启用条目不超过 256')
})

test('恢复的条目回到 inbox，最近使用为恢复时间，从恢复起 30 天内的整理不再归档它', async t => {
  let clock = NOW
  const host = await consolidationHost(t, { now: () => clock })
  const id = host.add('很久没读的约定 R1', { type: 'reference' })
  dated(host, id, { created: ago(40) })
  await host.consolidate()
  assert.equal((await host.item(id)).status, 'archived')
  const restoredAt = Date.now()
  assert.equal((await host.call(`/product/memory/archived/${id}/restore`, 'POST')).status, 200)
  const item = await host.item(id)
  assert.equal(item.status, 'active')
  assert.ok(Date.parse(item.lastUsedAt) >= restoredAt - 1000, '恢复算一次使用')
  assert.match((await memoryTool(host, { action: 'read', path: 'account/_inbox.md' })).text ?? '', /R1/, '回到 inbox')
  const used = Date.parse((await host.item(id)).lastUsedAt)
  clock = used + 29 * DAY
  await host.consolidate()
  assert.equal((await host.item(id)).status, 'active', '恢复后 29 天内的整理不归档')
  clock = used + 31 * DAY
  await host.consolidate()
  assert.equal((await host.item(id)).status, 'archived', '之后 30 天没读过照样归档')
})

test('已归入领域的条目 30 天没读过：整理把它从领域文件里移除，同一主题下常读的条目留下；领域里没有条目了文件一起删除', async t => {
  const host = await consolidationHost(t, { now: () => NOW })
  const read = host.add('周报每周五发 D1', { type: 'reference' }), unread = host.add('周报写风险 D2', { type: 'reference' })
  const alone = host.add('代码评审两人通过 D3', { type: 'reference' })
  host.file(call => JSON.stringify({ merge: [], domains: [{ slug: 'reporting', name: '汇报与写作', keywords: '周报、月报、日报' },
    { slug: 'dev-process', name: '研发流程', keywords: '代码评审、提交规范、合并' }],
    assign: [...inputOf(call).matchAll(/^\[([^\]]+)\] .*?(周报|代码评审)/gm)].map(([, id, word]) => ({ id, domain: word === '周报' ? 'reporting' : 'dev-process', topic: word === '周报' ? '周报' : '代码评审' })) }))
  await host.consolidate()
  const dir = join(host.home, 'memory', 'account')
  assert.deepEqual(readdirSync(dir).sort(), ['dev-process.md', 'reporting.md'])
  for (const id of [read, unread, alone]) dated(host, id, { created: ago(40) })
  dated(host, read, { created: ago(40), used: ago(2), uses: 3 })
  await host.consolidate()
  const status = Object.fromEntries(listItems(host.home).map(item => [item.id, item.status]))
  assert.deepEqual([status[read], status[unread], status[alone]], ['active', 'archived', 'archived'])
  assert.deepEqual(readdirSync(dir).sort(), ['reporting.md'], '研发流程空了，文件删除')
  const text = readFileSync(join(dir, 'reporting.md'), 'utf8')
  assert.ok(text.includes('D1') && !text.includes('D2'), text)
})

test('手动添加的临时记忆到期后不占 256 条名额，列表、整理预览和实际整理一致', async t => {
  let clock = NOW - 1
  const host = await consolidationHost(t, { now: () => clock, route: false })
  const items = Array.from({ length: CAP }, (_, index) => ({ content: `有效约定 V${index}`, type: 'reference' }))
  assert.equal((await host.call('/product/memory/import', 'POST', items)).data.imported, CAP)
  const added = await host.call('/product/memory/items', 'POST', { content: '到期的约定', type: 'reference',
    durability: 'temporary', expiresAt: new Date(NOW).toISOString() })
  assert.equal(added.status, 201)
  const list = async () => (await host.call('/product/memory/items')).data
  assert.equal((await list()).capReached, true)
  clock = NOW
  assert.equal((await list()).capReached, false)
  assert.equal((await host.call('/product/memory/consolidation/preview')).data.counts.overflow, 0)
  assert.equal((await host.consolidate()).archived.overflow, 0)
  assert.equal((await list()).items.filter(item => item.status === 'active').length, CAP)
})

test('写入不因条数被拒：超过 256 条时自动提取、记忆工具保存和设置页新增都成功；列表接口说明已超过上限', async t => {
  const host = await consolidationHost(t)
  for (let i = 0; i < CAP; i++) createItem(host.home, { content: `已有约定 W${i}`, type: 'reference' }, { origin: 'auto', source: 's' })
  assert.equal(createItem(host.home, { content: '自动提取的第 257 条', type: 'reference' }, { origin: 'auto', source: 's' }).created, true)
  assert.equal((await memoryTool(host, { action: 'save', type: 'reference', content: '记忆工具保存的一条' })).status, 'saved')
  assert.equal((await host.call('/product/memory/items', 'POST', { content: '设置页新增的一条', type: 'reference' })).status, 201)
  const listed = (await host.call('/product/memory/items')).data
  assert.deepEqual([listed.itemCap, listed.capReached], [CAP, true])
})

// The archive table as 0.8.0 created it: the reason CHECK without unused and overflow.
const ARCHIVE_0_8 = `DROP TRIGGER archive_forget; DROP TABLE archive;
CREATE TABLE archive (id INTEGER PRIMARY KEY AUTOINCREMENT, memory_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('exact', 'expired', 'similarity', 'llm')), target_id TEXT, batch_id INTEGER NOT NULL,
  archived_at TEXT NOT NULL, snapshot TEXT NOT NULL);
CREATE INDEX archive_memory ON archive (memory_id);
CREATE TRIGGER archive_forget AFTER DELETE ON memories BEGIN DELETE FROM archive WHERE memory_id = old.id; END;`

test('0.8.0 的库打开后：归档表接受长期未用与超出上限，原有归档行和编号保留、编号不复用，删除条目仍连带删除归档行，再次启动不变', async t => {
  const home = mkdtempSync(join(tmpdir(), 'archive-widened-'))
  const first = await extractionHost(t, { home })
  const { id } = (await first.call('/product/memory/items', 'POST', { content: '日报只列变化 A1', type: 'reference' })).data.item
  await first.dispose()
  const db = new DatabaseSync(join(home, 'memory', 'memory.db'))
  db.exec(ARCHIVE_0_8)
  const row = db.prepare("INSERT INTO archive (memory_id, reason, target_id, batch_id, archived_at, snapshot) VALUES (?, ?, NULL, 1, '2026-12-01T00:00:00.000Z', '{}')")
  row.run(id, 'exact'); row.run('other-1', 'llm'); row.run('other-2', 'expired')
  db.exec("DELETE FROM archive WHERE id = 3")
  db.prepare("UPDATE meta SET value = '8' WHERE key = 'schema_version'").run()
  db.close()
  let host = await extractionHost(t, { home })
  assert.deepEqual((await host.call('/product/memory-plugin/status')).data.migration, { state: 'done' })
  const rows = () => database(home).prepare('SELECT id, memory_id, reason FROM archive ORDER BY id').all().map(r => ({ ...r }))
  assert.deepEqual(rows(), [{ id: 1, memory_id: id, reason: 'exact' }, { id: 2, memory_id: 'other-1', reason: 'llm' }])
  const add = reason => database(home).prepare("INSERT INTO archive (memory_id, reason, target_id, batch_id, archived_at, snapshot) VALUES ('other-3', ?, NULL, 2, '2026-12-02T00:00:00.000Z', '{}')").run(reason).lastInsertRowid
  assert.equal(Number(add('overflow')), 4, '删掉的 3 号不复用')
  assert.equal(Number(add('unused')), 5)
  const { version } = listItems(home).find(item => item.id === id)
  assert.equal((await host.call(`/product/memory/items/${id}?version=${version}`, 'DELETE')).status, 200)
  assert.deepEqual(rows().map(r => r.id), [2, 4, 5], '删除条目连带删除它的归档行')
  await host.dispose()
  host = await extractionHost(t, { home })
  assert.deepEqual(rows().map(r => r.reason), ['llm', 'overflow', 'unused'])
})
