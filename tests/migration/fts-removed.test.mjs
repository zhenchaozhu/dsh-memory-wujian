// ADR-0007: memory search no longer uses SQLite FTS. A store from 0.8.0 drops its full-text index
// on open; the memory tool, the settings page and automatic extraction search by scoring items in
// memory, with the same word cutting; the memory tool keeps at most 8 query terms.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { database } from '../../store/db.mjs'
import { createItem } from '../../store/memory.mjs'
import { extractionHost, memoryTool } from '../support/extraction-host.mjs'

// The full-text index as store/memory-index.mjs created it up to 0.8.0 (its triggers call a
// function the plugin registered on every connection).
const FTS_SCHEMA_0_8 = `
CREATE VIRTUAL TABLE IF NOT EXISTS memory_search USING fts5(id UNINDEXED, content, tokenize = 'unicode61');
CREATE TRIGGER IF NOT EXISTS memory_search_insert AFTER INSERT ON memories BEGIN
  INSERT INTO memory_search (id, content) VALUES (new.id, memory_words(new.content)); END;
CREATE TRIGGER IF NOT EXISTS memory_search_delete AFTER DELETE ON memories BEGIN
  DELETE FROM memory_search WHERE id = old.id; END;
CREATE TRIGGER IF NOT EXISTS memory_search_update AFTER UPDATE OF id, content ON memories BEGIN
  DELETE FROM memory_search WHERE id = old.id;
  INSERT INTO memory_search (id, content) VALUES (new.id, memory_words(new.content)); END;
`

const ftsObjects = home => database(home).prepare("SELECT type, name FROM sqlite_master WHERE name LIKE 'memory_search%' ORDER BY name").all()
  .map(row => `${row.type} ${row.name}`)

test('0.8.0 的库打开后：全文索引表、触发器和 memories_indexed 标记已删除，条目完好，写入与搜索照常，再次启动不变', async t => {
  const home = mkdtempSync(join(tmpdir(), 'fts-removed-'))
  const first = await extractionHost(t, { home })
  const saved = await first.call('/product/memory/items', 'POST', { content: '日报只列变化 F1', type: 'reference' })
  assert.equal(saved.status, 201, JSON.stringify(saved.data))
  await first.dispose()
  const db = new DatabaseSync(join(home, 'memory', 'memory.db'))
  db.exec(FTS_SCHEMA_0_8)
  db.prepare('INSERT INTO memory_search (id, content) VALUES (?, ?)').run(saved.data.item.id, '日报 只 列 变化 F1')
  db.prepare("INSERT INTO meta (key, value) VALUES ('memories_indexed', '2026-12-01T00:00:00.000Z') ON CONFLICT (key) DO NOTHING").run()
  db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', '8') ON CONFLICT (key) DO UPDATE SET value = excluded.value").run()
  db.close()

  let host = await extractionHost(t, { home })
  assert.deepEqual((await host.call('/product/memory-plugin/status')).data.migration, { state: 'done' })
  assert.deepEqual(ftsObjects(home), [], '旧库仍有全文索引对象')
  assert.equal(database(home).prepare("SELECT 1 FROM meta WHERE key = 'memories_indexed'").get(), undefined)
  const added = await host.call('/product/memory/items', 'POST', { content: '周报每周五发 F2', type: 'reference' })
  assert.equal(added.status, 201, '旧触发器不得阻断写入：' + JSON.stringify(added.data))
  const search = async q => (await host.call('/product/memory/items?q=' + encodeURIComponent(q))).data.items.map(item => item.content)
  assert.deepEqual(await search('日报'), ['日报只列变化 F1'])
  assert.deepEqual(await search('周报'), ['周报每周五发 F2'])
  await host.dispose()
  host = await extractionHost(t, { home })
  assert.deepEqual(ftsObjects(home), [])
  assert.deepEqual(await search('日报'), ['日报只列变化 F1'])
})

test('记忆工具 search 去停用词后最多用 8 个词：第 9 个词起不参与检索，结果说明已截断', async t => {
  const host = await extractionHost(t)
  await host.call('/product/memory/items', 'POST', { content: '报销单每月二十五日前提交', type: 'reference' })
  const search = query => memoryTool(host, { action: 'search', query })
  const eight = '周报 日报 月报 例会 评审 发布 灰度 封版'
  const late = await search(`${eight} 报销单`)
  assert.equal(late.status, 'not_found', '第 9 个词不该参与检索')
  assert.match(late.note ?? '', /8 个/, '结果应说明查询已截断')
  const early = await search(`报销单 ${eight}`)
  assert.equal(early.status, 'found')
  assert.deepEqual(early.files.map(file => [file.path, file.hits]), [['account/_inbox.md', 1]])
  assert.match(early.note ?? '', /8 个/)
  const short = await search('报销单 提交')
  assert.equal('note' in short, false, '不超过 8 个词时没有截断说明')
})

test('256 条启用加 500 条已归档时，记忆工具与设置页的单次搜索都在 200 毫秒内', async t => {
  const host = await extractionHost(t)
  const db = database(host.home)
  for (let i = 0; i < 756; i++) {
    const { item } = createItem(host.home, { content: `第 ${i} 条约定：项目${i % 37} 的发布窗口、周报模板与值班交接要点 ${i}`, type: 'project' }, { origin: 'auto', source: 's' })
    if (i >= 256) db.prepare("UPDATE memories SET status = 'archived' WHERE id = ?").run(item.id)
  }
  const time = async run => { const started = performance.now(); await run(); return performance.now() - started }
  await memoryTool(host, { action: 'search', query: '发布窗口' }) // first call pays for module and statement warm-up
  const tool = await time(() => memoryTool(host, { action: 'search', query: '发布窗口 值班交接' }))
  const page = await time(() => host.call('/product/memory/items?q=' + encodeURIComponent('发布窗口 值班交接')))
  t.diagnostic(`memory tool search ${tool.toFixed(1)} ms, settings page search ${page.toFixed(1)} ms`)
  assert.ok(tool < 200, `记忆工具搜索 ${tool.toFixed(1)} ms`)
  assert.ok(page < 200, `设置页搜索 ${page.toFixed(1)} ms`)
})

test('搜索的切词与原来的全文索引一致：拉丁字母去掉附加符号，全角字母不与半角互通，大小写不敏感', async t => {
  const host = await extractionHost(t)
  for (const content of ['Café 菜单每周更新 T1', 'ＡＰＩ 文档放在研发空间 T2', 'Kibana 日志按 traceId 检索 T3'])
    assert.equal((await host.call('/product/memory/items', 'POST', { content, type: 'reference' })).status, 201)
  // Matching shows in the settings page's search, which lists items (the memory tool's answers files).
  const search = async query => (await host.call('/product/memory/items?q=' + encodeURIComponent(query))).data.items.map(item => item.content.split(' ').at(-1))
  assert.deepEqual(await search('cafe'), ['T1'])
  assert.deepEqual(await search('ＡＰＩ'), ['T2'])
  assert.deepEqual(await search('API'), [], '全角与半角不互通，与原来的 unicode61 一致')
  assert.deepEqual(await search('KIBANA TRACEID'), ['T3'])
})
