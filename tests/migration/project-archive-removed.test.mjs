// ADR-0004: the project archive is gone. The plugin no longer answers its route, an account store
// from before drops the archive's tables and metadata on open, and the Markdown files below
// memory/projects/ stay exactly as they were (the plugin no longer reads them).
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import * as plugin from '../../index.mjs'
import { database } from '../../store/db.mjs'
import { hostEffects } from '../support/host-effects.mjs'

const { apply } = plugin
const CWD = '/qa/project-w1'
const projectDir = (home, cwd = CWD) => join(home, 'memory/projects', createHash('sha256').update(cwd).digest('hex'))
const put = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }
const H1 = '0b6c1f9e-1111-4a5b-8c7d-000000000001', D1 = '0b6c1f9e-2222-4a5b-8c7d-000000000002'
const handoffText = (id, title, extra = {}) => ['---', JSON.stringify({ id, kind: 'chat', sourceSessionId: 'old-source', ...extra }), '---',
  '# ' + title, '', '## 已完成', '> 已核实位置：第 7 行H1', '', '## 待办', '> 待核第 8 行H1', ''].join('\n')
const documentText = (title, body) => ['---', JSON.stringify({ kind: 'procedure', sourceSessionId: 'old-doc' }), '---', '# ' + title, '', body, ''].join('\n')

function account(t) {
  const home = mkdtempSync(join(tmpdir(), 'project-archive-removed-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return home
}

// A handoff and a document as the 0.5.0 archive kept them, beside a first-version memory file.
const firstVersionAccount = (home, entries = JSON.stringify({ memory: { items: [] } })) => {
  put(join(home, 'memory/entries.json'), entries)
  put(join(projectDir(home), H1 + '.md'), handoffText(H1, '库存核对H1', { context: '用户：核对库存' }))
  put(join(projectDir(home), 'documents', D1 + '.md'), documentText('周报规范D1', '日报只列变化，D1 标记。'))
}

// Every file below memory/projects/ with its bytes and mtime, so "untouched" is checked exactly.
function projectFiles(home, dir = join(home, 'memory/projects'), out = {}) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) projectFiles(home, path, out)
    else out[path.slice(home.length + 1)] = { bytes: readFileSync(path).toString('base64'), mtimeNs: statSync(path, { bigint: true }).mtimeNs }
  }
  return out
}

// Every handler of an event in registration order; a waterfall hook (agent/pre-step) runs them as one
// chain in that order, each one's `next` calling the next handler and the last one's calling `last`.
function handlers() {
  const map = new Map()
  const on = (type, handler) => { if (!map.has(type)) map.set(type, []); map.get(type).push(handler) }
  const chain = (type, input, last) => {
    const list = map.get(type) ?? [], step = index => index < list.length ? list[index](input, () => step(index + 1)) : last()
    return step(0)
  }
  return { on, chain }
}

// A Host start as in the other plugin tests: apply, then effects; sessions all live in CWD.
// `ask` runs one user step and returns every system prompt section and runtime context rendered for it.
async function boot(t, home) {
  const hooks = handlers(), effects = hostEffects(), warnings = [], prompt = []
  apply({ on: hooks.on, logger: { warn: line => warnings.push(String(line)) }, effect: effects.effect, tools: { register() {} },
    systemPrompt: { section: entry => { prompt.push(entry) }, getSectionOrder: () => 0, context: entry => { prompt.push(entry) }, getContextOrder: () => 0 },
    sessions: { get: () => undefined },
    sessionPersistence: { stat: async id => id === 'missing' ? undefined : { header: { cwd: CWD }, eventCount: 0 } } }, { home })
  await effects.started()
  const stop = effects.stop
  t.after(stop)
  const endpoint = JSON.parse(readFileSync(join(home, 'memory/plugin-endpoint.json'), 'utf8'))
  const call = async (path, method = 'GET', body) => {
    const response = await fetch(`http://127.0.0.1:${endpoint.port}${path}`, { method,
      headers: { 'content-type': 'application/json', 'x-memory-plugin-secret': endpoint.secret },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: response.status, body: await response.json() }
  }
  const ask = async (id, text) => {
    const agent = { session: { id, seq: 0, header: { cwd: CWD }, surface: { nodes: [] }, eventAt: () => undefined } }
    await hooks.chain('agent/pre-step', { agent }, async () => ({ kind: 'enter', messages: [{ source: { kind: 'user' }, content: text }] }))
    return prompt.map(entry => entry.text({ agent })).join('\n')
  }
  return { call, ask, stop, warnings, prompt }
}

function snapshot(home, dir = home, out = {}) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) snapshot(home, path, out)
    else if (!/^memory\.db|^plugin-endpoint\.json$/.test(entry.name)) out[path.slice(home.length + 1)] = readFileSync(path, 'utf8')
  }
  return out
}

test('插件不再响应 /product/sessions/:id/archive：搜索、打开、写入都返回 404，项目目录不新增文件（ADR-0004）', async t => {
  const home = account(t)
  firstVersionAccount(home)
  const { call } = await boot(t, home)
  const before = projectFiles(home)
  for (const [path, method, body] of [['/product/sessions/s1/archive?q=' + encodeURIComponent('日报'), 'GET'],
    ['/product/sessions/s1/archive', 'GET'], ['/product/sessions/s1/archive/' + D1, 'GET'], ['/product/sessions/s1/archive/' + H1, 'GET'],
    ['/product/sessions/s1/archive', 'POST', { kind: 'procedure', title: '新档案', body: '不应保存' }],
    ['/product/sessions/s1/archive/' + D1, 'PUT', { title: '改写' }], ['/product/sessions/s1/archive/' + D1, 'DELETE']]) {
    const response = await call(path, method, body)
    assert.equal(response.status, 404, `${method} ${path}：${JSON.stringify(response.body)}`)
    assert.equal(response.body.error, '接口不存在。')
  }
  assert.deepEqual(projectFiles(home), before)
  // The session's own memory route is unaffected.
  assert.equal((await call('/product/sessions/s1/memory-policy')).status, 200)
})

// The archive's tables as store/projects.mjs created them up to 0.5.0.
const PROJECT_SCHEMA_0_5 = `
CREATE TABLE IF NOT EXISTS project_files (
  rowid INTEGER PRIMARY KEY, project TEXT NOT NULL, source TEXT NOT NULL CHECK (source IN ('handoff', 'document')),
  id TEXT NOT NULL, stamp TEXT NOT NULL, kind TEXT, title TEXT NOT NULL, body TEXT NOT NULL,
  source_session_id TEXT, evidence TEXT, note TEXT, UNIQUE (project, source, id));
CREATE VIRTUAL TABLE IF NOT EXISTS project_search USING fts5(title, body, tokenize = 'unicode61');
`

test('带 project_files、project_search 表和 projects_indexed 的旧库打开后：表与元数据已删除，记忆条目完好，memory/projects/ 文件字节与 mtime 不变', async t => {
  const home = account(t)
  firstVersionAccount(home)
  const old = new Date('2026-11-01T08:00:00.000Z')
  for (const file of [join(projectDir(home), H1 + '.md'), join(projectDir(home), 'documents', D1 + '.md')]) utimesSync(file, old, old)
  let plugin = await boot(t, home)
  const saved = await plugin.call('/product/memory/items', 'POST', { content: '日报只列变化 OLD1', type: 'reference' })
  assert.equal(saved.status, 201, JSON.stringify(saved.body))
  await plugin.stop()
  // The store as 0.5.0 left it: the archive's tables with an indexed file, and the metadata that marked the index.
  const db = new DatabaseSync(join(home, 'memory', 'memory.db'))
  db.exec(PROJECT_SCHEMA_0_5)
  const project = createHash('sha256').update(CWD).digest('hex')
  const { lastInsertRowid } = db.prepare(`INSERT INTO project_files (project, source, id, stamp, kind, title, body)
    VALUES (?, 'document', '0b6c1f9e-4444-4a5b-8c7d-000000000004', '1:1', 'procedure', '采购流程D4', '先比价再下单。')`).run(project)
  db.prepare('INSERT INTO project_search (rowid, title, body) VALUES (?, ?, ?)').run(lastInsertRowid, '采购 流程 D4', '先 比价 再 下单')
  db.prepare("INSERT INTO meta (key, value) VALUES ('projects_indexed', '2026-12-01T00:00:00.000Z') ON CONFLICT (key) DO NOTHING").run()
  db.close()
  const before = projectFiles(home)
  assert.equal(Object.keys(before).length, 2)

  plugin = await boot(t, home)
  assert.deepEqual((await plugin.call('/product/memory-plugin/status')).body.migration, { state: 'done' })
  const tables = database(home).prepare("SELECT name FROM sqlite_master WHERE name LIKE 'project%'").all().map(row => row.name)
  assert.deepEqual(tables, [], '旧库仍有档案表：' + tables.join(', '))
  assert.equal(database(home).prepare("SELECT 1 FROM meta WHERE key = 'projects_indexed'").get(), undefined)
  const items = (await plugin.call('/product/memory/items')).body.items
  assert.deepEqual(items.map(item => [item.id, item.content, item.status]), [[saved.body.item.id, '日报只列变化 OLD1', 'active']])
  assert.deepEqual(projectFiles(home), before)
  // A second start finds nothing left to drop and changes nothing.
  await plugin.stop()
  plugin = await boot(t, home)
  assert.deepEqual((await plugin.call('/product/memory/items')).body.items.map(item => item.content), ['日报只列变化 OLD1'])
  assert.deepEqual(projectFiles(home), before)
})

test('迁移失败时记忆接口返回 503 记忆不可用，memory/projects/ 文件不变；档案接口仍是 404', async t => {
  const home = account(t)
  firstVersionAccount(home, '{broken')
  const before = projectFiles(home)
  const { call } = await boot(t, home)
  assert.equal((await call('/product/memory-plugin/status')).body.migration.state, 'failed')
  for (const response of [await call('/product/memory/items'), await call('/product/memory/items', 'POST', { content: 'x', type: 'user' })]) {
    assert.equal(response.status, 503)
    assert.match(response.body.error, /^记忆不可用/)
  }
  assert.equal((await call('/product/sessions/s1/archive?q=' + encodeURIComponent('日报'))).status, 404)
  assert.deepEqual(projectFiles(home), before)
})

test('说“下次接着做”“继续”不再触发交接：模型请求中没有交接段落和旧交接内容，账号目录不新增文件', async t => {
  const home = account(t)
  firstVersionAccount(home)
  const { ask, prompt } = await boot(t, home)
  assert.ok(!prompt.some(entry => /handoff|archive/.test(entry.name)), '仍注册了交接或档案段落：' + prompt.map(entry => entry.name).join(', '))
  const before = snapshot(home)
  const rendered = [await ask('chat-save', '核对库存到第 9 行。待办：复查批次 427。下次接着做'), await ask('chat-next', '继续'),
    await ask('chat-next', '1'), await ask('chat-other', '接着上次的工作做')]
  for (const text of rendered) {
    for (const marker of ['交接', '档案', '库存核对H1', '第 7 行H1', '待核第 8 行H1', '周报规范D1', '批次 427', 'session:old-source']) {
      assert.ok(!text.includes(marker), marker + ' 出现在模型请求中')
    }
  }
  assert.deepEqual(snapshot(home), before)
})

test('插件导出中不再有定时任务交接与旧进度迁移函数（ADR-0003 第 3 步）', () => {
  for (const name of ['taskHandoff', 'resumeInstructions', 'retainEvent', 'legacyTaskProgress']) {
    assert.ok(!(name in plugin), '插件仍导出 ' + name)
  }
})
