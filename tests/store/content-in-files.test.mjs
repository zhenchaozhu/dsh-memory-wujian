// ADR-0007, ticket 05: an active item's content is only in its domain file. The table keeps '' in
// its place (disabled, pending and archived items keep theirs); a store from 0.10.0 moves it over
// once, checked; later opens put table and files back in line, the files winning.
import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { database } from '../../store/db.mjs'
import { createItem, listItems } from '../../store/memory.mjs'
import { extractionHost, memoryTool, visibleMemory } from '../support/extraction-host.mjs'
import { consolidationHost } from '../support/consolidation-host.mjs'

const tableContent = (home, id) => database(home).prepare('SELECT content FROM memories WHERE id = ?').get(id)?.content
const inbox = home => join(home, 'memory', 'account', '_inbox.md')
/** The account inbox's text; '' once the scope has no active item and its file is gone. */
const filed = home => existsSync(inbox(home)) ? readFileSync(inbox(home), 'utf8') : ''

/**
 * An account as 0.10.0 left it: items written, every active item's content in the table as well as
 * in the files, and no marker that the content moved. Returns the home and the items by name.
 */
async function storeAt010(t) {
  const home = mkdtempSync(join(tmpdir(), 'content-files-'))
  const host = await extractionHost(t, { home })
  const add = async fields => (await host.call('/product/memory/items', 'POST', { type: 'reference', ...fields })).data.item
  const items = { active: await add({ content: '回答先给结论 C1', type: 'feedback' }), report: await add({ content: '日报只列变化 C2' }) }
  const disabled = await add({ content: '停用的约定 C3' })
  items.disabled = (await host.call(`/product/memory/items/${disabled.id}`, 'PATCH', { status: 'disabled', version: disabled.version })).data.item
  items.pending = createItem(home, { content: '待确认的改写 C4', type: 'reference' }, { origin: 'auto', pendingOf: items.report.id }).item
  await host.dispose()
  const db = new DatabaseSync(join(home, 'memory', 'memory.db'))
  for (const item of [items.active, items.report]) db.prepare('UPDATE memories SET content = ? WHERE id = ?').run(item.content, item.id)
  db.prepare("DELETE FROM meta WHERE key = 'content_in_files'").run()
  db.close()
  return { home, items }
}

test('0.10.0 的库升级后：启用条目的正文只在文件里，表里留空；停用和待确认的正文仍在表里；设置页、搜索、带入看到的内容不变', async t => {
  const { home, items } = await storeAt010(t)
  const host = await extractionHost(t, { home })
  assert.deepEqual((await host.call('/product/memory-plugin/status')).data.migration, { state: 'done' })
  assert.equal(tableContent(home, items.active.id), '')
  assert.equal(tableContent(home, items.report.id), '')
  assert.equal(tableContent(home, items.disabled.id), '停用的约定 C3')
  assert.equal(tableContent(home, items.pending.id), '待确认的改写 C4')
  const listed = (await host.call('/product/memory/items')).data.items
  assert.deepEqual(listed.map(item => item.content).sort(), ['停用的约定 C3', '回答先给结论 C1', '日报只列变化 C2'])
  assert.deepEqual((await host.call('/product/memory/items?q=' + encodeURIComponent('日报'))).data.items.map(item => item.content), ['日报只列变化 C2'])
  assert.match(await visibleMemory(host), /日报只列变化 C2/)
  const pending = (await host.call('/product/memory/pending')).data.items
  assert.deepEqual(pending.map(entry => [entry.pending.content, entry.original.content]), [['待确认的改写 C4', '日报只列变化 C2']])
})

test('升级时文件写不进去：库不可用并说明原因，表里的正文一条不少；修好后下次启动完成升级', { skip: process.getuid?.() === 0 && 'root 不受目录权限限制' }, async t => {
  const { home, items } = await storeAt010(t)
  const dir = join(home, 'memory', 'account')
  chmodSync(dir, 0o500)
  t.after(() => { if (existsSync(dir)) chmodSync(dir, 0o700) })
  let host = await extractionHost(t, { home })
  const status = (await host.call('/product/memory-plugin/status')).data.migration
  assert.equal(status.state, 'failed', JSON.stringify(status))
  await host.dispose()
  const db = new DatabaseSync(join(home, 'memory', 'memory.db'), { readOnly: true })
  assert.equal(db.prepare('SELECT content FROM memories WHERE id = ?').get(items.active.id).content, '回答先给结论 C1', '表里的正文还在')
  db.close()
  chmodSync(dir, 0o700)
  host = await extractionHost(t, { home })
  assert.deepEqual((await host.call('/product/memory-plugin/status')).data.migration, { state: 'done' })
  assert.equal(tableContent(home, items.active.id), '')
  assert.ok(listItems(home).some(item => item.content === '回答先给结论 C1'))
})

test('停用后正文回到表里、文件里没有它；再启用时正文回到文件；整理归档过期条目时正文随归档进表', async t => {
  const host = await consolidationHost(t)
  const item = (await host.call('/product/memory/items', 'POST', { content: '可停用的约定 S1', type: 'reference' })).data.item
  const off = (await host.call(`/product/memory/items/${item.id}`, 'PATCH', { status: 'disabled', version: item.version })).data.item
  assert.equal(tableContent(host.home, item.id), '可停用的约定 S1')
  assert.ok(!filed(host.home).includes('可停用的约定 S1'))
  await host.call(`/product/memory/items/${item.id}`, 'PATCH', { status: 'active', version: off.version })
  assert.equal(tableContent(host.home, item.id), '')
  assert.ok(filed(host.home).includes('可停用的约定 S1'))
  const expired = host.add('过期的临时约定 S2', { durability: 'temporary', expiresAt: '2020-01-01T00:00:00.000Z' })
  assert.ok(filed(host.home).includes('过期的临时约定 S2'), '过期但未归档的仍在文件里')
  assert.equal((await memoryTool(host, { action: 'search', query: '临时' })).status, 'not_found', '过期的不会被搜到')
  await host.consolidate()
  const archived = (await host.call('/product/memory/archived')).data.items.find(entry => entry.id === expired)
  assert.equal(archived.item.content, '过期的临时约定 S2')
  assert.equal(tableContent(host.home, expired), '过期的临时约定 S2')
  assert.ok(!filed(host.home).includes('过期的临时约定 S2'))
})

test('启动时表与文件对不上：以文件为准修正并记录 warning', async t => {
  const home = mkdtempSync(join(tmpdir(), 'content-files-'))
  let host = await extractionHost(t, { home })
  const add = async content => (await host.call('/product/memory/items', 'POST', { content, type: 'reference' })).data.item
  const kept = await add('保留的约定 R1'), lost = await add('文件里被删掉的约定 R2')
  const edited = (await host.call(`/product/memory/items/${kept.id}`, 'PATCH', { content: '保留的约定（改过） R1', version: kept.version })).data.item
  await host.dispose()
  // As a crash between the files and the commit could leave them: R2's entry gone from the file,
  // a filed entry R3 the table never got, and R1 filed at a version the table does not have.
  const text = readFileSync(inbox(home), 'utf8')
  const entries = text.split(/(?=\n### )/)
  const r1 = entries.find(part => part.includes(kept.id)).replace(` · v${edited.version} · `, ` · v${edited.version + 3} · `)
  const r3 = r1.replace(kept.id, '0b6c1f9e-3333-4a5b-8c7d-000000000003').replace('保留的约定（改过） R1', '只在文件里的约定 R3')
  writeFileSync(inbox(home), [entries[0], ...entries.slice(1).filter(part => !part.includes(lost.id) && !part.includes(kept.id)), r1, r3].join(''))
  host = await extractionHost(t, { home })
  const listed = listItems(home)
  assert.ok(!listed.some(item => item.id === lost.id), '文件里没有的启用条目被移除')
  assert.equal(listed.find(item => item.id === '0b6c1f9e-3333-4a5b-8c7d-000000000003')?.content, '只在文件里的约定 R3')
  assert.equal(listed.find(item => item.id === kept.id).version, edited.version + 3)
  assert.equal(host.warnings.filter(line => /domain file/.test(line)).length, 3, host.warnings.join('\n'))
})

test('文件恢复条目时保留核心偏好语义', async t => {
  const home = mkdtempSync(join(tmpdir(), 'content-files-'))
  let host = await extractionHost(t, { home })
  const item = (await host.call('/product/memory/items', 'POST', { content: '账号级核心偏好 R4', isCore: true })).data.item
  await host.dispose()
  const db = new DatabaseSync(join(home, 'memory', 'memory.db'))
  db.prepare('DELETE FROM memories WHERE id = ?').run(item.id)
  db.close()
  host = await extractionHost(t, { home })
  const restored = listItems(home).find(entry => entry.id === item.id)
  assert.deepEqual([restored.isCore, restored.type], [true, undefined])
})

test('按旧版本编辑返回 409，文件不变', async t => {
  const host = await extractionHost(t)
  const item = (await host.call('/product/memory/items', 'POST', { content: '有版本的约定 V1', type: 'reference' })).data.item
  await host.call(`/product/memory/items/${item.id}`, 'PATCH', { content: '有版本的约定（新） V1', version: item.version })
  const before = readFileSync(inbox(host.home), 'utf8')
  const stale = await host.call(`/product/memory/items/${item.id}`, 'PATCH', { content: '用旧版本改 V1', version: item.version })
  assert.equal(stale.status, 409)
  assert.equal(readFileSync(inbox(host.home), 'utf8'), before)
})

/** A store with one written item, stopped; returns the home, the item and the account inbox's text. */
async function stopped(t, content) {
  const home = mkdtempSync(join(tmpdir(), 'content-files-'))
  const host = await extractionHost(t, { home })
  const item = (await host.call('/product/memory/items', 'POST', { content, type: 'reference' })).data.item
  await host.dispose()
  return { home, item, text: readFileSync(inbox(home), 'utf8') }
}
const journal = home => join(home, 'memory', '.files-journal.json')

test('文件已改写但事务没提交就崩溃：下次启动把文件放回改写前；事务已提交：保留新文件；两种情况日志都删掉', async t => {
  const crashed = await stopped(t, '崩溃前的约定 J1')
  // As a crash leaves it: the journal of a write whose token never committed, and the rewritten file.
  writeFileSync(journal(crashed.home), JSON.stringify({ token: 'never-committed', files: { 'account/_inbox.md': crashed.text } }))
  writeFileSync(inbox(crashed.home), crashed.text.replace('崩溃前的约定 J1', '没提交的改写 J1'))
  const host = await extractionHost(t, { home: crashed.home })
  assert.equal(readFileSync(inbox(crashed.home), 'utf8'), crashed.text)
  assert.equal(listItems(crashed.home)[0].content, '崩溃前的约定 J1')
  assert.equal(existsSync(journal(crashed.home)), false)
  assert.ok(host.warnings.some(line => /put back/.test(line)))

  const committed = await stopped(t, '已提交的约定 J2')
  const raw = new DatabaseSync(join(committed.home, 'memory', 'memory.db'), { readOnly: true })
  const token = raw.prepare("SELECT value FROM meta WHERE key = 'files_journal'").get().value
  raw.close()
  writeFileSync(journal(committed.home), JSON.stringify({ token, files: { 'account/_inbox.md': null } }))
  await extractionHost(t, { home: committed.home })
  assert.equal(readFileSync(inbox(committed.home), 'utf8'), committed.text, '已提交的写入保留新文件')
  assert.equal(existsSync(journal(committed.home)), false)
})

test('一个范围的文件整个不见了：库拒绝打开并说明，表里的条目一条不删', async t => {
  const { home, item } = await stopped(t, '文件被移走的约定 G1')
  rmSync(inbox(home))
  const host = await extractionHost(t, { home })
  const status = (await host.call('/product/memory-plugin/status')).data.migration
  assert.equal(status.state, 'failed', JSON.stringify(status))
  await host.dispose()
  const db = new DatabaseSync(join(home, 'memory', 'memory.db'), { readOnly: true })
  assert.ok(db.prepare('SELECT 1 FROM memories WHERE id = ?').get(item.id), '条目还在')
  db.close()
})

test('运行中文件里少了一条启用条目：读取返回记忆不可用，不会把空正文当真写回去', async t => {
  const host = await extractionHost(t)
  const item = (await host.call('/product/memory/items', 'POST', { content: '会被手动删掉的约定 H1', type: 'reference' })).data.item
  writeFileSync(inbox(host.home), readFileSync(inbox(host.home), 'utf8').split(/(?=\n### )/)[0])
  const listed = await host.call('/product/memory/items')
  assert.equal(listed.status, 503, JSON.stringify(listed.data))
  const disabled = await host.call(`/product/memory/items/${item.id}`, 'PATCH', { status: 'disabled', version: item.version })
  assert.equal(disabled.status, 503)
  assert.equal(tableContent(host.home, item.id), '', '没有把空正文写进表里')
})

test('导出、忘记、恢复归档都拿到文件里的正文', async t => {
  const host = await consolidationHost(t)
  const kept = (await host.call('/product/memory/items', 'POST', { content: '导出的约定 E1', type: 'reference' })).data.item
  assert.deepEqual((await host.call('/product/memory/export')).data.items.map(item => item.content), ['导出的约定 E1'])
  host.add('重复的约定 E2'); host.add('重复的约定E2')
  await host.consolidate()
  const [archived] = (await host.call('/product/memory/archived')).data.items
  assert.match(archived.item.content, /重复的约定/)
  await host.call(`/product/memory/archived/${archived.id}/restore`, 'POST')
  assert.equal(tableContent(host.home, archived.id), '', '恢复后正文回到文件')
  assert.ok(filed(host.home).includes(archived.item.content))
  await host.call(`/product/memory/items/${kept.id}?version=${kept.version}`, 'DELETE')
  assert.ok(!filed(host.home).includes('导出的约定 E1'))
  assert.equal((await host.call('/product/memory/items', 'POST', { content: '导出的约定 E1', type: 'reference' })).status, 409, '忘记的内容进了不要记住名单')
})
