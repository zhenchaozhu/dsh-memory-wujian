import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, writePolicy } from '../../index.mjs'
import { database } from '../../store/db.mjs'
import { listItems } from '../../store/memory.mjs'
import { hostEffects } from '../support/host-effects.mjs'
import { indexText } from '../../store/memory-view.mjs'
// Loaded this way so the red run reports each behaviour instead of one missing module.
const { searchMemories } = await import('../../store/search.mjs').catch(() => ({ searchMemories: () => assert.fail('store/search.mjs 未导出 searchMemories') }))

const count = (text, marker) => text.split(marker).length - 1

function account(t) {
  const home = mkdtempSync(join(tmpdir(), 'relevance-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return home
}

// A Host start as in the other plugin tests. `session(cwd)` gives what one session sees of memory:
// the plugin's system prompt section and its memory tool (ADR-0006).
async function boot(t, home, config = {}) {
  const hooks = [], sections = new Map(), contexts = new Map(), tools = new Map(), effects = hostEffects()
  const handlers = new Map()
  apply({ on: (type, handler) => { if (type === 'agent/pre-step') hooks.push(handler); if (!handlers.has(type)) handlers.set(type, []); handlers.get(type).push(handler) },
    logger: { warn() {} }, effect: effects.effect, tools: { register: definition => { tools.set(definition.name, definition); return () => {} } },
    systemPrompt: { section: s => sections.set(s.name, s.text), getSectionOrder: () => 0, context: c => contexts.set(c.name, c.text), getContextOrder: () => 0 },
    sessions: { get: () => undefined }, sessionPersistence: { stat: async () => undefined } }, { home, ...config })
  await effects.started()
  t.after(effects.stop)
  const endpoint = JSON.parse(readFileSync(join(home, 'memory/plugin-endpoint.json'), 'utf8'))
  const call = async (path, method = 'GET', body) => {
    const response = await fetch(`http://127.0.0.1:${endpoint.port}${path}`, { method,
      headers: { 'content-type': 'application/json', 'x-memory-plugin-secret': endpoint.secret },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: response.status, body: await response.json() }
  }
  const add = async item => {
    const response = await call('/product/memory/items', 'POST', item)
    assert.equal(response.status, 201, JSON.stringify(response.body))
    return response.body.item
  }
  const patch = async (item, change) => (await call('/product/memory/items/' + item.id, 'PATCH', { version: item.version, ...change })).body.item
  const session = (cwd, id = randomUUID()) => {
    const agent = { session: { id, header: { cwd }, surface: { nodes: [] } } }
    return {
      system: () => sections.get('dsh-memory-jzt')({ agent }),
      // One model step with `message`: the request's hooks run, then what it carries of memory.
      async step(message) {
        let run = async () => ({ kind: 'enter', messages: [{ source: { kind: 'user' }, content: [{ type: 'text', text: message }] }] })
        for (const hook of hooks) { const next = run; run = () => hook({ agent }, next) }
        await run()
        return { system: sections.get('dsh-memory-jzt')({ agent }), contexts: [...contexts.values()].map(text => typeof text === 'function' ? text({ agent }) : text).join('') }
      },
      tool: args => tools.get('memory').execute(args, { callId: 'c', name: 'memory', arguments: args, agent, signal: new AbortController().signal }),
      turn: () => { for (const handler of handlers.get('session/event') ?? []) handler(agent.session, { type: 'turn/start' }) },
    }
  }
  return { call, add, patch, session, contexts }
}

test('系统提示里是核心偏好（永久、账号级的身份背景与协作偏好，最多 20 条）和记忆索引；其他条目的原文不进系统提示', async t => {
  const home = account(t)
  const { add, session } = await boot(t, home)
  const P = Array.from({ length: 22 }, () => randomUUID())
  for (const marker of P) await add({ content: '称呼偏好 ' + marker, type: 'user' })
  const X1 = randomUUID(), X2 = randomUUID(), R1 = randomUUID()
  await add({ content: '本周回复用英文 ' + X1, type: 'feedback', durability: 'temporary', expiresAt: new Date(Date.now() + 864e5).toISOString() })
  await add({ content: '提交前跑测试 ' + X2, type: 'feedback', workspace: '/w1' })
  await add({ content: '采购流程 ' + R1, type: 'reference' })
  const system = session('/w1').system()
  assert.equal(P.filter(marker => system.includes(marker)).length, 20)
  assert.deepEqual([count(system, X1), count(system, X2), count(system, R1)], [0, 0, 0], '索引只写导航，不写原文')
  assert.match(system, /## 当前工作区\n- 新记忆 · 1 条 → workspace\/_inbox\.md/)
  assert.match(system, /## 账号级\n- 新记忆 · 24 条 → account\/_inbox\.md/)
  assert.doesNotMatch(session('/w2').system(), /当前工作区/, '其他工作区的会话看不到 /w1 的文件')
})

test('长材料不影响带入：同一会话先发短问题再发 5000 字周报，两次请求的系统提示完全相同，运行时上下文里没有记忆', async t => {
  const home = account(t)
  const { add, session, contexts } = await boot(t, home)
  await add({ content: '回答先给结论 L1', type: 'feedback' })
  await add({ content: 'A 项目发版窗口周二周四 L2', type: 'project' })
  const one = session('/w1')
  const short = await one.step('现在几点')
  const long = await one.step('本周周报：\n' + 'A 项目发版、灰度、封版、风险与求助。'.repeat(250))
  assert.equal(long.system, short.system)
  assert.equal(long.contexts, '', '没有记忆工作集')
  assert.equal(contexts.size, 0, '插件不再注册运行时上下文')
  assert.ok(!long.system.includes('L2'))
})

test('read 按索引路径读文件，带 topic 只读一节，记录使用次数；search 只返回路径不含原文、不计数；越界路径一律拒绝', async t => {
  const home = account(t)
  const { add, session } = await boot(t, home)
  const report = await add({ content: '日报只列变化 Q1', type: 'reference' })
  await add({ content: 'A 项目发版先灰度 Q2', type: 'project', workspace: '/w1' })
  const a = session('/w1'), b = session('/w2')
  const found = await a.tool({ action: 'search', query: '日报' })
  assert.deepEqual(found, { status: 'found', files: [{ path: 'account/_inbox.md', domain: '新记忆', topics: ['新记忆'], hits: 1 }] }, '命中的主题')
  assert.ok(!JSON.stringify(found).includes('Q1'), 'search 不返回原文')
  assert.equal(listItems(home).find(item => item.id === report.id).useCount, 0, 'search 不计数')
  const read = await a.tool({ action: 'read', path: 'account/_inbox.md' })
  assert.equal(read.status, 'read')
  assert.ok(read.text.includes('日报只列变化 Q1') && read.text.includes(`### ${report.id} · reference · v${report.version} · active`))
  assert.ok(!read.text.includes('<!--'), '不带元数据注释')
  const afterRead = listItems(home).find(item => item.id === report.id)
  assert.deepEqual([afterRead.useCount, afterRead.version], [1, report.version], 'read 计数，不改条目版本')
  assert.ok((await a.tool({ action: 'read', path: 'account/_inbox.md', topic: '新记忆' })).text.includes('Q1'))
  assert.deepEqual(await a.tool({ action: 'read', path: 'account/_inbox.md', topic: '不存在的主题' }),
    { status: 'not_found', error: '该文件里没有这个主题。', path: 'account/_inbox.md', topics: '新记忆' }, '返回错误和该文件的主题列表')
  assert.ok((await a.tool({ action: 'read', path: 'workspace/_inbox.md' })).text.includes('Q2'))
  for (const path of ['workspace/_inbox.md', '../account/_inbox.md', '/etc/passwd', join(home, 'memory', 'account', '_inbox.md')]) {
    const refused = await b.tool({ action: 'read', path })
    assert.equal(refused.status, 'not_found', path)
    assert.ok(!JSON.stringify(refused).includes('Q2'), path)
  }
})

test('停用、待确认、已归档、过期的条目不计入索引，也读不到；保存一条后下一次请求的新记忆条数加 1', async t => {
  const home = account(t)
  const { add, patch, session } = await boot(t, home)
  const kept = await add({ content: '保留的约定 V1', type: 'reference' })
  const off = await add({ content: '要停用的约定 V2', type: 'reference' })
  await patch(off, { status: 'disabled' })
  await add({ content: '已过期的约定 V3', type: 'reference', durability: 'temporary', expiresAt: '2020-01-01T00:00:00.000Z' })
  const one = session('/w1')
  assert.match(one.system(), /新记忆 · 1 条 → account\/_inbox\.md/)
  const text = (await one.tool({ action: 'read', path: 'account/_inbox.md' })).text
  assert.ok(text.includes('V1') && !text.includes('V2') && !text.includes('V3'))
  await one.tool({ action: 'save', type: 'reference', content: '新保存的约定 V4' })
  assert.match(one.system(), /新记忆 · 2 条 → account\/_inbox\.md/)
  assert.ok((await one.tool({ action: 'read', path: 'account/_inbox.md' })).text.includes('V4'), '不用等整理就能读到')
  void kept
})

test('索引与 read 按会话策略里的工作区，而不是会话头的路径（与保存时的口径一致）', async t => {
  const home = account(t)
  const { add, session } = await boot(t, home)
  await add({ content: '只在 /wp 生效的约定 PW1', type: 'project', workspace: '/wp' })
  const id = randomUUID()
  writePolicy(home, id, true, '/wp')
  const moved = session('/somewhere-else', id)
  assert.match(moved.system(), /当前工作区\n- 新记忆 · 1 条 → workspace\/_inbox\.md/)
  assert.ok((await moved.tool({ action: 'read', path: 'workspace/_inbox.md' })).text.includes('PW1'))
  assert.doesNotMatch(session('/somewhere-else').system(), /当前工作区/, '同一路径下没有策略的会话按会话头，看不到 /wp 的文件')
})

test('每轮记忆读取上限默认不限；配置为 2 时一轮内第 3 次 read 只返回提示，新的一轮重新计数', async t => {
  const home = account(t)
  const { add, session } = await boot(t, home, { tool: { readsPerTurn: 2 } })
  await add({ content: '可读的约定 T1', type: 'reference' })
  const one = session('/w1')
  one.turn()
  assert.equal((await one.tool({ action: 'read', path: 'account/_inbox.md' })).status, 'read')
  assert.equal((await one.tool({ action: 'read', path: 'account/_inbox.md' })).status, 'read')
  const third = await one.tool({ action: 'read', path: 'account/_inbox.md' })
  assert.equal(third.status, 'limited')
  assert.ok(!JSON.stringify(third).includes('T1'))
  one.turn()
  assert.equal((await one.tool({ action: 'read', path: 'account/_inbox.md' })).status, 'read')
  const unlimited = await boot(t, account(t))
  await unlimited.add({ content: '可读的约定 T2', type: 'reference' })
  const free = unlimited.session('/w1')
  for (let i = 0; i < 5; i++) assert.equal((await free.tool({ action: 'read', path: 'account/_inbox.md' })).status, 'read')
})

test('记忆关闭的会话没有记忆段落，记忆工具也拒绝', async t => {
  const home = account(t)
  const { add, session, call } = await boot(t, home)
  await add({ content: '回答先给结论 O1', type: 'feedback' })
  const id = randomUUID()
  writePolicy(home, id, false)
  const closed = session('/w1', id)
  assert.equal(closed.system(), '')
  await assert.rejects(closed.tool({ action: 'read', path: 'account/_inbox.md' }))
  await call('/product/memory/settings', 'PUT', { enabled: false })
  assert.equal(session('/w1').system(), '', '总开关关闭时也没有')
})

test('索引超过 1200 字时先省略条数少的领域的主题名，仍超出再把最小的领域合并成“其他领域”一行', () => {
  const files = Array.from({ length: 60 }, (_, i) => ({ file: `d${i}.md`, logical: `account/d${i}.md`, domain: `领域${i}`,
    topics: Array.from({ length: 6 }, (_, j) => `主题${i}-${j}`).join('、'), entries: Array.from({ length: i + 1 }, () => ({})) }))
  const small = indexText(files.slice(0, 3))
  assert.ok(small.includes('主题0-0'), '没超预算时保留主题名')
  const text = indexText(files)
  assert.ok(text.length <= 1200, String(text.length))
  assert.ok(text.includes('其他领域'), text)
  assert.ok(text.includes('领域59'), '条数最多的领域留在索引里')
  assert.ok(!text.includes('领域0 '), '条数最少的领域并进了其他领域')
})

test('searchMemories：按“日报格式”找到日报只列变化，只返回 active 条目并按工作区过滤', async t => {
  const home = account(t)
  const { add } = await boot(t, home)
  const report = await add({ content: '这个项目的日报只列变化 K1', type: 'reference' })
  const scoped = await add({ content: '日报发到项目群 K2', type: 'project', workspace: '/w1' })
  await add({ content: '日报模板已停用 K3', type: 'reference', status: 'disabled' })
  const db = database(home), now = new Date().toISOString()
  for (const [id, status] of [['k4', 'pending'], ['k5', 'archived']]) {
    db.prepare(`INSERT INTO memories (id, content, type, durability, origin, status, pinned, version, created_at, updated_at, position, category, source_label, updated_day)
      VALUES (?, ?, 'reference', 'permanent', 'auto', ?, 0, 1, ?, ?, 99, '经验约定', '自动', '2026-12-03')`).run(id, `日报草稿 ${id}`, status, now, now)
  }
  const found = searchMemories(home, { query: '日报格式', workspace: '/w2', limit: 8 })
  assert.deepEqual(found, [listItems(home).find(item => item.id === report.id)])
  assert.deepEqual(searchMemories(home, { query: '日报格式', workspace: '/w1', limit: 8 }).map(item => item.id).sort(), [report.id, scoped.id].sort())
  assert.equal(searchMemories(home, { query: '日报', workspace: '/w1', limit: 1 }).length, 1)
  assert.deepEqual(searchMemories(home, { query: '？', workspace: '/w1', limit: 8 }), [])
})

test('导入与逐条写入都同步检索索引', async t => {
  const home = account(t)
  const { call, add, patch } = await boot(t, home)
  const ids = query => searchMemories(home, { query, workspace: null, limit: 8 }).map(item => item.content)
  await call('/product/memory/import', 'POST', { items: [{ id: 'c1', text: '周报用表格' }] })
  assert.deepEqual(ids('周报'), ['周报用表格'])
  const [imported] = listItems(home)
  await patch(imported, { content: '月报用图表' })
  assert.deepEqual([ids('周报'), ids('月报')], [[], ['月报用图表']])
  await call(`/product/memory/items/${imported.id}?version=${imported.version + 1}`, 'DELETE')
  assert.deepEqual(ids('月报'), [])
  const item = await add({ content: '合同归档到法务', type: 'reference' })
  assert.deepEqual(ids('合同'), ['合同归档到法务'])
  await patch(item, { content: '发票归档到财务' })
  assert.deepEqual([ids('合同'), ids('发票')], [[], ['发票归档到财务']])
})

// The store as the schema-2 release left it: migrated, projects indexed, no memory index.
const SCHEMA_2 = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK (id = 1), enabled INTEGER NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('auto', 'explicit')), revision INTEGER NOT NULL, updated_at TEXT);
CREATE TABLE blocked (position INTEGER PRIMARY KEY, text TEXT NOT NULL);
CREATE TABLE memories (
  id TEXT PRIMARY KEY, content TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('user', 'feedback', 'project', 'reference')),
  durability TEXT NOT NULL CHECK (durability IN ('permanent', 'temporary')), expires_at TEXT, workspace TEXT,
  origin TEXT NOT NULL CHECK (origin IN ('manual', 'conversation', 'auto', 'import', 'consolidated')), source TEXT,
  status TEXT NOT NULL CHECK (status IN ('active', 'disabled', 'pending', 'archived')),
  pinned INTEGER NOT NULL, version INTEGER NOT NULL, legacy_label TEXT,
  use_count INTEGER NOT NULL DEFAULT 0, last_used_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  position INTEGER NOT NULL, category TEXT NOT NULL, source_label TEXT NOT NULL, updated_day TEXT NOT NULL,
  edited_by_user INTEGER NOT NULL DEFAULT 0);
CREATE TABLE session_policies (key TEXT PRIMARY KEY, enabled INTEGER NOT NULL, workspace TEXT, from_seq INTEGER);
INSERT INTO settings VALUES (1, 1, 'auto', 3, NULL);
INSERT INTO meta VALUES ('migrated', '2026-12-01T00:00:00.000Z'), ('projects_indexed', '2026-12-01T00:00:00.000Z'), ('schema_version', '2');
INSERT INTO memories (id, content, type, durability, origin, status, pinned, version, created_at, updated_at, position, category, source_label, updated_day)
  VALUES ('old', '这个项目的日报只列变化 OLD', 'reference', 'permanent', 'import', 'active', 0, 1, '2026-12-01', '2026-12-01', 0, '经验约定', '手动添加', '2026-12-01');
`

test('从 schema 2 升级上来的账号：已有记忆能被搜到，也写进了领域文件能读到', async t => {
  const home = account(t)
  mkdirSync(join(home, 'memory'))
  const db = new DatabaseSync(join(home, 'memory', 'memory.db'))
  db.exec(SCHEMA_2)
  db.close()
  const { session } = await boot(t, home)
  assert.deepEqual(searchMemories(home, { query: '日报格式', workspace: '/w', limit: 8 }).map(item => item.id), ['old'])
  assert.equal(count((await session('/w').tool({ action: 'read', path: 'account/_inbox.md' })).text, 'OLD'), 1)
})
