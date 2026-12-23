// ADR-0005: vector retrieval is gone. A store from 0.7.0 drops the vector tables and settings on
// open, the endpoint key left in the Host's credential store is removed at start, the internal
// interface no longer knows vectors, and nothing ever requests an embedding again.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { database } from './store/db.mjs'
import { scopeDir } from './store/domain-files.mjs'
import { extractionHost, fakeSession, until, visibleMemory } from './test-support/extraction-host.mjs'
import { legacyWriter } from './test-support/legacy-credential-fixture.mjs'

const KEY = 'dsh-memory-jzt/vector-endpoint'

/** The Host's credential store (DSH `credentials` service shape); `deleteFails` makes it refuse deletes. */
function credentialStore({ deleteFails = false } = {}) {
  const records = new Map(), deletes = []
  return {
    records, deletes,
    readRecord: async key => records.get(key),
    describeRecord: async key => ({ configured: records.has(key), writable: !deleteFails }),
    listRecords: async () => [...records].map(([key, record]) => ({ key, kind: record.kind })),
    modifyRecord: async (key, mutate) => { const next = await mutate(records.get(key)); if (next !== undefined) records.set(key, next); return next },
    async deleteRecord(key) { deletes.push(key); if (deleteFails) throw Object.assign(new Error('read-only store'), { code: 'EROFS' }); records.delete(key) },
  }
}

/** A loopback OpenAI-compatible endpoint that records every request it receives. */
async function recorder(t) {
  const requests = []
  const server = createServer((request, response) => {
    requests.push(`${request.method} ${request.url}`)
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ object: 'list', data: [{ object: 'embedding', index: 0, embedding: [1, 0] }], usage: { prompt_tokens: 1, total_tokens: 1 } }))
  })
  await new Promise(done => server.listen(0, '127.0.0.1', done))
  t.after(() => new Promise(done => server.close(done)))
  return { requests, baseURL: `http://127.0.0.1:${server.address().port}/v1` }
}

// The vector tables as store/vector-schema.mjs created them in 0.7.0 (schema 7).
const VECTOR_SCHEMA_0_7 = `
CREATE TABLE IF NOT EXISTS memory_vectors (memory_id TEXT PRIMARY KEY, model TEXT NOT NULL, dim INTEGER NOT NULL,
  vector BLOB NOT NULL, updated_at TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS memory_vectors_content AFTER UPDATE OF id, content ON memories
  WHEN old.content IS NOT new.content OR old.id IS NOT new.id BEGIN DELETE FROM memory_vectors WHERE memory_id = old.id; END;
CREATE TRIGGER IF NOT EXISTS memory_vectors_forget AFTER DELETE ON memories BEGIN DELETE FROM memory_vectors WHERE memory_id = old.id; END;
CREATE TABLE IF NOT EXISTS vector_usage (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, day TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('backfill', 'query')), model TEXT NOT NULL, inputs INTEGER NOT NULL,
  prompt_tokens INTEGER NOT NULL, total_tokens INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS vector_usage_day ON vector_usage (day);
`

/**
 * An account home whose store is what 0.7.0 left with vector retrieval switched on against `baseURL`:
 * the vector tables with an item's vector and a usage row, and the switch, endpoint and model settings.
 */
async function vectorAccount(t, baseURL) {
  const home = mkdtempSync(join(tmpdir(), 'vector-removed-'))
  const first = await extractionHost(t, { home })
  const saved = await first.call('/product/memory/items', 'POST', { content: '日报只列变化 V1', type: 'reference' })
  assert.equal(saved.status, 201, JSON.stringify(saved.data))
  await first.dispose()
  const db = new DatabaseSync(join(home, 'memory', 'memory.db'))
  db.exec(VECTOR_SCHEMA_0_7)
  db.prepare('INSERT INTO memory_vectors (memory_id, model, dim, vector, updated_at) VALUES (?, ?, 2, ?, ?)')
    .run(saved.data.item.id, 'emb-1', new Uint8Array(new Float32Array([1, 0]).buffer), '2026-12-01T00:00:00.000Z')
  db.prepare("INSERT INTO vector_usage (at, day, kind, model, inputs, prompt_tokens, total_tokens) VALUES ('2026-12-01T00:00:00.000Z', '2026-12-01', 'query', 'emb-1', 1, 3, 3)").run()
  for (const [key, value] of [['vector_enabled', true], ['vector_base_url', baseURL], ['vector_model', 'emb-1']])
    db.prepare('INSERT INTO local_config (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value))
  db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', '7') ON CONFLICT (key) DO UPDATE SET value = excluded.value").run()
  db.close()
  return { home, item: saved.data.item }
}

const vectorObjects = home => database(home).prepare("SELECT type, name FROM sqlite_master WHERE name LIKE '%vector%' ORDER BY name").all()
  .map(row => `${row.type} ${row.name}`)

test('0.7.0 开过向量检索的库打开后：向量表、触发器、索引和向量设置都已删除，条目完好，再次启动不变', async t => {
  const endpoint = await recorder(t)
  const { home, item } = await vectorAccount(t, endpoint.baseURL)
  let host = await extractionHost(t, { home })
  assert.deepEqual((await host.call('/product/memory-plugin/status')).data.migration, { state: 'done' })
  assert.deepEqual(vectorObjects(home), [], '旧库仍有向量对象')
  const settings = database(home).prepare("SELECT key FROM local_config WHERE key LIKE 'vector%'").all()
  assert.deepEqual(settings, [], '旧库仍有向量设置')
  const items = (await host.call('/product/memory/items')).data.items
  assert.deepEqual(items.map(entry => [entry.id, entry.content, entry.status]), [[item.id, '日报只列变化 V1', 'active']])
  await host.dispose()
  host = await extractionHost(t, { home })
  assert.deepEqual(vectorObjects(home), [])
  assert.deepEqual((await host.call('/product/memory/items')).data.items.map(entry => entry.content), ['日报只列变化 V1'])
})

async function originalStore(t) {
  const home = mkdtempSync(join(tmpdir(), 'memory-upgrade-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const writer = await legacyWriter(home, '0.7.0')
  try {
    const { item } = writer.old.createItem(home, { content: '账号约定 V7', type: 'reference' })
    writer.old.createItem(home, { content: '工作区约定 W7', type: 'project', workspace: '/project' })
    writer.db.prepare("INSERT INTO memory_vectors VALUES (?, 'emb-1', 1, x'01020304', 'now')").run(item.id)
    writer.db.exec("INSERT INTO local_config VALUES ('vector_enabled', 'true')")
    return home
  } finally { writer.close() }
}

function assertOriginal(file) {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    assert.equal(db.prepare("SELECT value FROM meta WHERE key='schema_version'").get().value, '7')
    assert.equal(db.prepare("SELECT COUNT(*) AS total FROM sqlite_master WHERE name='domains'").get().total, 0)
    assert.equal(db.prepare('SELECT COUNT(*) AS total FROM memory_search').get().total, 2)
    assert.equal(db.prepare('SELECT hex(vector) AS bytes FROM memory_vectors').get().bytes, '01020304')
    assert.equal(db.prepare("SELECT value FROM local_config WHERE key='vector_enabled'").get().value, 'true')
    assert.deepEqual(db.prepare('SELECT content FROM memories ORDER BY rowid').all().map(row => row.content), ['账号约定 V7', '工作区约定 W7'])
  } finally { db.close() }
}

test('0.7.0 迁移失败保留原库、向量凭据和已有文件，重试成功后备份仍是旧库', async t => {
  const home = await originalStore(t), dir = join(home, 'memory')
  const credentials = credentialStore()
  credentials.records.set(KEY, { kind: 'api-key', key: 'old-vector' })
  const account = join(dir, 'account'), blocked = join(dir, 'workspaces')
  mkdirSync(account)
  writeFileSync(join(account, 'previous.md'), '迁移前的文件')
  writeFileSync(blocked, '模拟工作区目录不可写')
  const failed = await extractionHost(t, { home, services: { credentials } })
  assert.equal((await failed.call('/product/memory-plugin/status')).data.migration.state, 'failed')
  await failed.dispose()
  assertOriginal(join(dir, 'memory.db'))
  assert.deepEqual(credentials.deletes, [])
  assert.equal(existsSync(join(account, '_inbox.md')), false)
  assert.equal(readFileSync(join(account, 'previous.md'), 'utf8'), '迁移前的文件')
  rmSync(blocked)
  const host = await extractionHost(t, { home, services: { credentials } })
  assert.equal((await host.call('/product/memory-plugin/status')).data.migration.state, 'done')
  assert.deepEqual((await host.call('/product/memory/items')).data.items.map(item => item.content).sort(), ['工作区约定 W7', '账号约定 V7'])
  assert.deepEqual(credentials.deletes, [KEY])
  assertOriginal(join(dir, 'memory.db.bak-7'))
})

test('0.7.0 旧库需清理无效时区时，文件迁移失败仍保留旧结构，备份不含待清理值', async t => {
  const home = await originalStore(t), dir = join(home, 'memory')
  const control = new DatabaseSync(join(dir, 'memory.db'))
  try {
    control.exec("INSERT INTO session_policies(key,enabled,time_zone) VALUES('old-zone',0,'invalid-private-zone')")
  } finally { control.close() }
  writeFileSync(join(dir, 'workspaces'), '模拟工作区目录不可写')
  const host = await extractionHost(t, { home })
  assert.equal((await host.call('/product/memory-plugin/status')).data.migration.state, 'failed')
  assertOriginal(join(dir, 'memory.db'))
  const backup = join(dir, 'memory.db.bak-7')
  assertOriginal(backup)
  assert.equal(readFileSync(backup).includes('invalid-private-zone'), false)
  const original = new DatabaseSync(join(dir, 'memory.db'), { readOnly: true })
  try {
    assert.equal(original.prepare("SELECT time_zone FROM session_policies WHERE key='old-zone'").get().time_zone, 'invalid-private-zone')
  } finally { original.close() }
})

test('工作区已有只读文件时，回滚仍清除先写入的账号文件', async context => {
  const home = await originalStore(context), dir = join(home, 'memory')
  const workspace = join(dir, scopeDir('/project')), prior = join(workspace, '_inbox.md')
  mkdirSync(workspace, { recursive: true })
  writeFileSync(prior, '保留工作区原件')
  chmodSync(workspace, 0o500)
  try {
    const host = await extractionHost(context, { home })
    assert.equal((await host.call('/product/memory-plugin/status')).data.migration.state, 'failed')
    assertOriginal(join(dir, 'memory.db'))
    assert.equal(readFileSync(prior, 'utf8'), '保留工作区原件')
    assert.equal(existsSync(join(dir, 'account', '_inbox.md')), false)
    assert.equal(existsSync(join(dir, '.files-journal.json')), false)
  } finally { chmodSync(workspace, 0o700) }
})

test('所有领域文件写完后提交失败，原有 Markdown 恢复，新文件和迁移日志清除', async t => {
  const home = await originalStore(t), dir = join(home, 'memory')
  const previous = join(dir, 'account', '_inbox.md')
  mkdirSync(join(dir, 'account'))
  writeFileSync(previous, '迁移前的内容')
  const control = new DatabaseSync(join(dir, 'memory.db'))
  try {
    control.exec(`CREATE TRIGGER stop_move BEFORE INSERT ON meta WHEN new.key='content_in_files'
      BEGIN SELECT raise(ABORT,'stop after writing files'); END`)
  } finally { control.close() }
  const host = await extractionHost(t, { home })
  assert.equal((await host.call('/product/memory-plugin/status')).data.migration.state, 'failed')
  assert.ok(host.warnings.some(message => message.includes('stop after writing files')))
  assertOriginal(join(dir, 'memory.db'))
  assert.equal(readFileSync(previous, 'utf8'), '迁移前的内容')
  assert.equal(existsSync(join(dir, '.files-journal.json')), false)
  assert.deepEqual(readdirSync(join(dir, 'workspaces'), { recursive: true }).filter(name => name.endsWith('.md')), [])
})

test('插件启动时删除凭据库里的向量端点记录，其他记录不动', async t => {
  const credentials = credentialStore()
  credentials.records.set(KEY, { kind: 'api-key', key: 'sk-old-vector' })
  credentials.records.set('other-plugin/key', { kind: 'api-key', key: 'keep' })
  const host = await extractionHost(t, { services: { credentials } })
  await (async () => { for (let i = 0; i < 100 && credentials.records.has(KEY); i++) await new Promise(done => setTimeout(done, 10)) })()
  assert.equal(credentials.records.has(KEY), false, '向量端点记录仍在凭据库里')
  assert.deepEqual([...credentials.records.keys()], ['other-plugin/key'])
  assert.equal((await host.call('/product/memory-plugin/status')).status, 200)
})

test('凭据库不可写时只记录 warning，插件照常启动；没有记录时不尝试删除', async t => {
  const failing = credentialStore({ deleteFails: true })
  failing.records.set(KEY, { kind: 'api-key', key: 'sk-old-vector' })
  const host = await extractionHost(t, { services: { credentials: failing } })
  await (async () => { for (let i = 0; i < 100 && !host.warnings.some(line => /vector/.test(line)); i++) await new Promise(done => setTimeout(done, 10)) })()
  assert.ok(host.warnings.some(line => /vector/.test(line)), '没有记录 warning：' + host.warnings.join(' | '))
  assert.ok(!host.warnings.join('\n').includes('sk-old-vector'), 'warning 不得包含 Key')
  assert.equal((await host.call('/product/memory-plugin/status')).status, 200)
  const saved = await host.call('/product/memory/items', 'POST', { content: '照常可写', type: 'reference' })
  assert.equal(saved.status, 201)

  const empty = credentialStore()
  await extractionHost(t, { services: { credentials: empty } })
  await new Promise(done => setTimeout(done, 50))
  assert.deepEqual(empty.deletes, [])
})

test('内部接口不再有向量：设置与插件状态里没有 vector，保存设置时带 vector 字段返回 400 且什么都不写', async t => {
  const host = await extractionHost(t)
  const settings = await host.call('/product/memory/settings')
  assert.equal(settings.status, 200)
  assert.equal('vector' in settings.data, false, '设置里仍有 vector：' + JSON.stringify(settings.data.vector))
  const status = await host.call('/product/memory-plugin/status')
  assert.equal('vector' in status.data, false, '插件状态里仍有 vector')
  const refused = await host.call('/product/memory/settings', 'PUT', { dailyLimit: 5000, vector: { enabled: true } })
  assert.equal(refused.status, 400, JSON.stringify(refused.data))
  assert.equal((await host.call('/product/memory/settings')).data.dailyLimit, 100000, '被拒绝的修改不应写入任何部分')
})

test('旧库留有开启的向量设置和端点 Key 时：搜索、设置页搜索、自动提取、每步工作集与预览、整理都只走关键词，端点收不到任何请求', async t => {
  const endpoint = await recorder(t)
  const { home } = await vectorAccount(t, endpoint.baseURL)
  const credentials = credentialStore()
  credentials.records.set(KEY, { kind: 'api-key', key: 'sk-old-vector' })
  const host = await extractionHost(t, { home, services: { credentials } })
  const found = await host.tools.get('memory').execute({ action: 'search', query: '日报' },
    { callId: 'c', name: 'memory', arguments: {}, agent: { session: { id: 's1', header: { cwd: '/w1' } } }, signal: new AbortController().signal })
  assert.deepEqual(found.files.map(entry => [entry.path, entry.hits]), [['account/_inbox.md', 1]])
  const listed = await host.call('/product/memory/items?q=' + encodeURIComponent('报告格式'))
  assert.equal(listed.status, 200)
  assert.deepEqual(listed.data.items, [], '近义表述不再靠向量命中')
  // One automatic extraction: the session goes idle after a turn and its new content goes out.
  fakeSession(host).turn('以后周报都按结论、风险、计划三段写，日报只列变化，不写例行事项。')
  await until(() => host.calls.some(call => call.purpose === 'memory-extraction'), '自动提取请求')
  // What a session sees of memory (ADR-0006), the settings page's index preview, and a consolidation run.
  assert.match(await visibleMemory(host), /日报只列变化 V1/)
  assert.equal((await host.call('/product/memory/preview?' + new URLSearchParams({ q: '报告格式', workspace: '/w1' }))).status, 200)
  const run = await host.call('/product/memory/consolidation', 'POST')
  assert.equal(run.status, 202, JSON.stringify(run.data))
  await until(async () => (await host.call('/product/memory/consolidation/runs')).data.runs.some(entry => entry.id === run.data.id && entry.status !== 'running'), '整理结束')
  await new Promise(done => setTimeout(done, 100))
  assert.deepEqual(endpoint.requests, [], '向量端点收到了请求')
})
