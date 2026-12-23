import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import * as plugin from '../../index.mjs'
import { listItems } from '../../store/memory.mjs'
import { searchMemories } from '../../store/search.mjs'
import { legacyWriter } from '../support/legacy-credential-fixture.mjs'
import { hostEffects } from '../support/host-effects.mjs'

const { apply, readPolicy, writePolicy } = plugin
const key = id => createHash('sha256').update(id).digest('hex')
const count = (text, marker) => text.split(marker).length - 1
const put = (home, path, value) => {
  mkdirSync(dirname(join(home, path)), { recursive: true })
  writeFileSync(join(home, path), typeof value === 'string' ? value : JSON.stringify(value))
}
function account(t) {
  const home = mkdtempSync(join(tmpdir(), 'memory-store-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return home
}
// Every file below the account home with its bytes, so "untouched" is checked byte for byte.
function snapshot(home, dir = home, out = {}) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) snapshot(home, path, out)
    else if (!/^memory\.db|^plugin-endpoint\.json$/.test(entry.name)) out[path.slice(home.length + 1)] = readFileSync(path, 'utf8')
  }
  return out
}

// Starts the plugin the way a Host start does: apply, then its effects (internal API).
async function boot(t, home, stat = async () => undefined) {
  let render; const effects = hostEffects(), warnings = []
  apply({ on() {}, logger: { warn: line => warnings.push(String(line)) }, effect: effects.effect, tools: { register() {} },
    systemPrompt: { section: s => { if (s.name === 'dsh-memory-jzt') render = s.text }, getSectionOrder: () => 0, context() {}, getContextOrder: () => 0 },
    sessions: { get: () => undefined }, sessionPersistence: { stat } }, { home })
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
  const prompt = (cwd, id = 's') => render({ agent: { session: { id, header: { cwd } } } })
  return { call, prompt, stop, warnings }
}

const items = [
  { id: 'l1', text: 'L1-启用的工作背景', category: '工作背景', project: '', source: '手动添加', sourceId: '', updated: '2026-01-02', enabled: true },
  { id: 'l2', text: 'L2-停用的沟通偏好', category: '沟通偏好', project: '', source: '对话中记住', sourceId: 'old-a', updated: '2026-01-03', enabled: false },
  { id: 'l3', text: 'L3-绑定W1的项目决策', category: '项目与决策', project: '', workspace: '/w1', source: '对话中记住', sourceId: 'old-b', updated: '2026-01-04', enabled: true },
  { id: 'l4', text: 'L4-带旧标签的经验约定', category: '经验约定', project: '旧项目', source: '小智自动记住', sourceId: '', updated: '2026-01-05', enabled: true },
]
const firstVersion = home => {
  put(home, 'memory/entries.json', { version: 1, revision: 7, updatedAt: '2026-01-06T00:00:00.000Z',
    memory: { enabled: true, mode: 'auto', blocked: ['我偏好用表格汇报N1'], items } })
  put(home, 'product/memory.json', { revision: 2, memory: { items: [{ text: 'STALE-旧位置' }] } })
  put(home, 'memory/AGENTS.md', '# 长期记忆\n\n- L1-启用的工作背景\n')
  put(home, `memory/session-policies/${key('A')}.json`, { enabled: true, workspace: '/w1', fromSeq: 3 })
  put(home, `memory/session-policies/${key('B')}.json`, { enabled: false, workspace: '/w1' })
}

test('首版账号目录升级后条目、启用状态、工作区、名单与会话开关不变，旧记忆文档删除且只带入一次', async t => {
  const home = account(t)
  firstVersion(home)
  const before = snapshot(home)
  let plugin = await boot(t, home)
  const stored = await plugin.call('/product/memory/items')
  assert.equal(stored.status, 200)
  assert.deepEqual(stored.body.items.map(item => [item.id, item.content, item.status, item.workspace, item.source]),
    items.map(item => [item.id, item.text, item.enabled ? 'active' : 'disabled', item.workspace ?? null, item.sourceId || null]))
  assert.deepEqual(stored.body.items.map(item => [item.id, item.scope, item.isCore]), [
    ['l1', 'account', true], ['l2', 'account', true], ['l3', 'workspace', false], ['l4', 'account', true],
  ])
  assert.deepEqual(stored.body.items.map(item => item.origin), ['manual', 'conversation', 'conversation', 'auto'])
  const { enabled, mode } = (await plugin.call('/product/memory/settings')).body
  assert.deepEqual({ enabled, mode }, { enabled: true, mode: 'auto' })
  // The name list is not shown on the page; its content is refused as a new item.
  assert.equal((await plugin.call('/product/memory/items', 'POST', { content: '我偏好用表格汇报N1', type: 'feedback' })).status, 409)
  assert.deepEqual(listItems(home).map(item => [item.id, item.type, item.durability, item.pinned, item.status, item.workspace, item.legacyLabel, item.version]), [
    ['l1', 'user', 'permanent', true, 'active', null, null, 1],
    ['l2', 'feedback', 'permanent', false, 'disabled', null, null, 1],
    ['l3', 'project', 'permanent', false, 'active', '/w1', null, 1],
    ['l4', 'feedback', 'permanent', false, 'active', null, '旧项目', 1],
  ])
  const w1 = plugin.prompt('/w1', 'A')
  // The section holds core preferences only; the W1 project item is found for W1 and comes in through the working set.
  assert.deepEqual(['L1-', 'L2-', 'L3-', 'L4-', 'STALE'].map(marker => count(w1, marker)), [1, 0, 0, 1, 0])
  assert.equal(count(plugin.prompt('/w2', 'A'), 'L3-'), 0)
  const decisions = workspace => searchMemories(home, { query: '项目决策', workspace, limit: 8 }).map(item => item.id)
  assert.deepEqual([decisions('/w1'), decisions('/w2')], [['l3'], []])
  assert.equal(plugin.prompt('/w1', 'B'), '')
  assert.deepEqual(readPolicy(home, 'A'), { enabled: true, workspace: '/w1', fromSeq: 3 })
  assert.deepEqual(readPolicy(home, 'B'), { enabled: false, workspace: '/w1' })
  assert.deepEqual((await plugin.call('/product/memory-plugin/status')).body, { uiApiVersion: 1, loaded: true, migration: { state: 'done' },
    usage: { today: { promptTokensNoCache: 0, promptTokensCached: 0, completionTokens: 0, reasoningTokens: 0, total: 0 }, dailyLimit: 100000 },
    consolidation: { canUseModel: false, reason: '没有可用的模型路由' } })
  assert.equal(existsSync(join(home, 'memory/AGENTS.md')), false)
  for (const path of ['memory/entries.json', 'product/memory.json', `memory/session-policies/${key('A')}.json`]) assert.equal(existsSync(join(home, path)), false, path)
  const expectedBackup = JSON.parse(before['memory/entries.json'])
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'memory/entries.v1-backup.json'), 'utf8')), expectedBackup)
  assert.equal(readFileSync(join(home, 'product/memory.v1-backup.json'), 'utf8'), before['product/memory.json'])
  assert.equal(readFileSync(join(home, `memory/session-policies.v1-backup/${key('B')}.json`), 'utf8'), before[`memory/session-policies/${key('B')}.json`])
  await plugin.stop()
  plugin = await boot(t, home)
  assert.equal((await plugin.call('/product/memory/items')).body.items.length, 4)
  assert.equal(count(plugin.prompt('/w1', 'A'), 'L1-'), 1)
  assert.equal(existsSync(join(home, 'memory/AGENTS.md')), false)
})

test('已迁移账号带普通文本老备份时，升级和正常重启均保持原会话设置与条目', async t => {
  const home = account(t)
  firstVersion(home)
  const writer = await legacyWriter(home)
  writer.close()
  const path = join(home, 'memory/entries.v1-backup.json')
  const original = Buffer.from('普通旧备份记录  \r\n')
  writeFileSync(path, original)
  for (let start = 0; start < 2; start++) {
    const plugin = await boot(t, home, async id => id === 'B' && { header: { cwd: '/w1' } })
    const status = await plugin.call('/product/memory-plugin/status')
    assert.deepEqual([status.status, status.body.migration], [200, { state: 'done' }])
    const list = await plugin.call('/product/memory/items')
    assert.equal(list.status, 200)
    assert.deepEqual(list.body.items.map(item => item.id).sort(), ['l1', 'l2', 'l3', 'l4'])
    assert.deepEqual(await plugin.call('/product/sessions/B/memory-policy'), { status: 200, body: { enabled: false } })
    assert.equal(plugin.prompt('/w1', 'B'), '')
    assert.deepEqual(readFileSync(path), original)
    await plugin.stop()
  }
})

test('已提交的暂存清理持续被占用时，多次启动均公开待清理并关闭读取', async t => {
  const home = account(t)
  put(home, 'memory/entries.json', { memory: { items: [items[0]] } })
  put(home, 'memory/AGENTS.md', '普通旧文件')
  const remove = fs.rmSync
  const fault = t.mock.method(fs, 'rmSync', (path, ...args) => {
    if (String(path).startsWith(join(home, 'memory/.credential-retirement-')) && path.endsWith('.old')) {
      throw Object.assign(new Error('staged file busy'), { code: 'EBUSY' })
    }
    return remove(path, ...args)
  })
  syncBuiltinESMExports()
  try {
    for (let start = 0; start < 3; start++) {
      const plugin = await boot(t, home)
      const status = await plugin.call('/product/memory-plugin/status')
      assert.equal(status.status, 200)
      assert.equal(status.body.migration.state, 'pending_cleanup')
      assert.doesNotMatch(status.body.migration.error, /迁移失败/)
      assert.equal((await plugin.call('/product/memory/items')).status, 503)
      await plugin.stop()
    }
  } finally { fault.mock.restore(); syncBuiltinESMExports() }
  const plugin = await boot(t, home)
  assert.deepEqual((await plugin.call('/product/memory-plugin/status')).body.migration, { state: 'done' })
  assert.deepEqual((await plugin.call('/product/memory/items')).body.items.map(item => item.id), ['l1'])
})

test('只有旧位置 product/memory.json 时从它迁入', async t => {
  const home = account(t)
  put(home, 'product/memory.json', { revision: 4, updatedAt: '2026-01-01T00:00:00.000Z', memory: { items: [{ id: 'o1', text: '旧布局里的长期记忆' }] } })
  const plugin = await boot(t, home)
  const { body } = await plugin.call('/product/memory/items')
  assert.deepEqual(body.items.map(item => item.content), ['旧布局里的长期记忆'])
  assert.match(plugin.prompt('/any'), /旧布局里的长期记忆/)
})

test('迁移失败时状态带原因，首版文件不动，记忆不带入、写入返回记忆不可用，下次启动重试', async t => {
  const home = account(t)
  firstVersion(home)
  put(home, 'memory/entries.json', '{ not json')
  const before = snapshot(home)
  let plugin = await boot(t, home)
  const status = (await plugin.call('/product/memory-plugin/status')).body
  assert.equal(status.migration.state, 'failed')
  assert.match(status.migration.error, /entries\.json/)
  assert.equal(status.usage, null, '库不可用时没有用量')
  assert.equal('vector' in status, false, '状态里不再有向量（ADR-0005）')
  const read = await plugin.call('/product/memory/items')
  assert.equal(read.status, 503)
  assert.match(read.body.error, /^记忆不可用/)
  const write = await plugin.call('/product/memory/settings', 'PUT', { enabled: false })
  assert.equal(write.status, 503)
  assert.equal((await plugin.call('/product/memory/items', 'POST', { content: 'x', type: 'user' })).status, 503)
  assert.equal(plugin.prompt('/w1', 'A'), '')
  assert.equal(readPolicy(home, 'B').enabled, false, '关闭记忆的会话在迁移失败期间仍是关闭的')
  assert.throws(() => writePolicy(home, 'C', false), /记忆不可用/)
  assert.deepEqual(snapshot(home), before)
  await plugin.stop()
  assert.deepEqual(snapshot(home), before)
  put(home, 'memory/entries.json', { revision: 1, memory: { items: [{ id: 'r1', text: '修复后的记忆' }] } })
  plugin = await boot(t, home)
  assert.deepEqual((await plugin.call('/product/memory-plugin/status')).body.migration, { state: 'done' })
  assert.match(plugin.prompt('/w1', 'A'), /修复后的记忆/)
  assert.equal(readPolicy(home, 'B').enabled, false)
})

test('导入已提交、WAL 清理待重试时状态页不谎称迁移失败，读写仍不可用，释放读者后重试恢复', async t => {
  const home = account(t)
  const { old, close } = await legacyWriter(home)
  const { item } = old.createItem(home, { type: 'project', content: '安全事实' })
  close()
  // A reader opens the WAL before boot and holds it through the plugin's startup checkpoint:
  // the logical import (schema upgrade, credential cleanup pass) commits — the first-version
  // files are already retired — but the trailing VACUUM/checkpoint cannot finish while this
  // connection sits inside a transaction.
  const reader = new DatabaseSync(join(home, 'memory/memory.db'))
  reader.exec('BEGIN; SELECT count(*) FROM memories')
  try {
    const plugin = await boot(t, home)
    const status = (await plugin.call('/product/memory-plugin/status')).body
    assert.equal(status.migration.state, 'pending_cleanup')
    assert.doesNotMatch(status.migration.error, /迁移失败/, '已提交的导入不能被说成迁移失败')
    assert.equal(status.usage, null)
    assert.equal('vector' in status, false)
    const read = await plugin.call('/product/memory/items')
    assert.equal(read.status, 503)
    assert.match(read.body.error, /^记忆不可用/)
    await plugin.stop()
  } finally { reader.close() }
  const after = await boot(t, home)
  assert.deepEqual((await after.call('/product/memory-plugin/status')).body.migration, { state: 'done' })
  assert.deepEqual((await after.call('/product/memory/items')).body.items.map(entry => [entry.id, entry.content]), [[item.id, '安全事实']])
})

test('空账号不生成记忆文档；带入的是标题、核心偏好、使用说明与记忆索引，不再自称生成文件，插件不再导出记忆文档渲染', async t => {
  const home = account(t)
  const plugin = await boot(t, home)
  assert.deepEqual((await plugin.call('/product/memory/items')).body, { items: [], coreIds: [], workspaces: [], itemCap: 256, capReached: false })
  const { enabled, mode } = (await plugin.call('/product/memory/settings')).body
  assert.deepEqual({ enabled, mode }, { enabled: true, mode: 'auto' })
  assert.equal(plugin.prompt('/w'), '')
  await plugin.call('/product/memory/items', 'POST', { content: '停用的', type: 'feedback', status: 'disabled' })
  await plugin.call('/product/memory/items', 'POST', { content: '  用户偏好表格  ', type: 'feedback' })
  const prompt = plugin.prompt('/w')
  assert.ok(prompt.startsWith('# 长期记忆\n\n以下内容由平台保存，仅在相关任务中参考；用户当前明确的说法优先于这里的内容。\n\n- 用户偏好表格\n'), prompt)
  assert.match(prompt, /## 记忆索引[\s\S]*## 账号级\n- 新记忆 · 1 条 → account\/_inbox\.md/, 'ADR-0006：核心偏好之后是使用说明与记忆索引')
  assert.ok(!prompt.includes('停用的'))
  assert.equal(existsSync(join(home, 'memory/AGENTS.md')), false)
  assert.equal('renderMemoryDocument' in (await import('../../index.mjs')), false)
})

test('条目总数没有上限：已有 500 条时照常逐条新增和导入（首版的 500 条上限已去掉）', async t => {
  const home = account(t)
  const plugin = await boot(t, home)
  const full = { items: Array.from({ length: 500 }, (_, i) => ({ text: 'x' + i })) }
  assert.equal((await plugin.call('/product/memory/import', 'POST', full)).status, 200)
  const added = await plugin.call('/product/memory/items', 'POST', { content: '第 501 条', type: 'user' })
  assert.equal(added.status, 201, JSON.stringify(added.body))
  const more = await plugin.call('/product/memory/import', 'POST', { items: [{ text: '第 502 条' }, { text: '第 503 条' }] })
  assert.deepEqual([more.status, more.body.imported], [200, 2])
  assert.equal((await plugin.call('/product/memory/items')).body.items.length, 503)
})

test('首版文件损坏时，迁移失败原因不带出文件内容', async t => {
  const home = account(t)
  const secret = '用户的私密记忆' + Math.random()
  // An unquoted value: V8's parse error quotes the surrounding source text.
  put(home, 'memory/entries.json', `{"memory":{"items":[{"text":${secret}}]}}`)
  const plugin = await boot(t, home)
  const status = (await plugin.call('/product/memory-plugin/status')).body
  assert.equal(status.migration.state, 'failed')
  assert.match(status.migration.error, /entries\.json/)
  const read = await plugin.call('/product/memory/items')
  for (const text of [status.migration.error, read.body.error]) assert.doesNotMatch(text, new RegExp(secret.slice(0, 6)))
})

test('迁移因文件系统错误失败时，状态接口和 503 响应不带出账号目录路径，详情只进 Host 日志', { skip: process.getuid?.() === 0 && 'root 可以读取 0 权限文件' }, async t => {
  const home = account(t)
  put(home, 'memory/entries.json', { memory: { items: [] } })
  chmodSync(join(home, 'memory/entries.json'), 0)
  const plugin = await boot(t, home)
  const { migration } = (await plugin.call('/product/memory-plugin/status')).body
  const read = await plugin.call('/product/memory/items')
  assert.deepEqual([migration.state, read.status], ['failed', 503])
  const path = new RegExp(home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  for (const text of [migration.error, read.body.error]) {
    assert.doesNotMatch(text, path)
    assert.match(text, /EACCES/, '对外带错误码')
  }
  assert.match(plugin.warnings.join('\n'), /migration failed[\s\S]*EACCES/, 'Host 日志里有详情')
  assert.match(plugin.warnings.join('\n'), path, '详情（含路径）只在 Host 日志里')
})

test('迁移遇到导入本身未措辞的错误时，对外只给固定文案和错误码，路径只进 Host 日志', async t => {
  const home = account(t)
  // The first-version policy directory is a file: reading it fails with the file system's own message.
  put(home, 'memory/session-policies', 'not a directory')
  const plugin = await boot(t, home)
  const { migration } = (await plugin.call('/product/memory-plugin/status')).body
  const read = await plugin.call('/product/memory/items')
  assert.deepEqual([migration.state, read.status], ['failed', 503])
  const path = new RegExp(home.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  assert.equal(migration.error, '迁移失败（ENOTDIR），详情见 Host 日志。')
  assert.doesNotMatch(read.body.error, path)
  assert.match(plugin.warnings.join('\n'), path)
})

test('逐条接口：版本号不一致返回 409 且不覆盖，写一条不影响其他条目的版本', async t => {
  const home = account(t)
  const plugin = await boot(t, home)
  const g1 = await plugin.call('/product/memory/items', 'POST', { content: 'G1-核心偏好', type: 'feedback' })
  assert.equal(g1.status, 201)
  assert.deepEqual([g1.body.item.version, g1.body.item.pinned, g1.body.item.origin, g1.body.item.status, g1.body.item.durability], [1, true, 'manual', 'active', 'permanent'])
  const g2 = (await plugin.call('/product/memory/items', 'POST', { content: 'G2-另一条', type: 'user', workspace: '/w' })).body.item
  assert.match(plugin.prompt('/w'), /G1-核心偏好/)
  const id = g1.body.item.id, path = '/product/memory/items/' + id
  const off = await plugin.call(path, 'PATCH', { version: 1, status: 'disabled' })
  assert.deepEqual([off.status, off.body.item.version, off.body.item.status], [200, 2, 'disabled'])
  assert.doesNotMatch(plugin.prompt('/w'), /G1-/)
  const stale = await plugin.call(path, 'PATCH', { version: 1, content: '过时的修改' })
  assert.deepEqual([stale.status, stale.body.version], [409, 2])
  assert.equal(listItems(home).find(item => item.id === id).content, 'G1-核心偏好')
  const other = await plugin.call('/product/memory/items/' + g2.id, 'PATCH', { version: 1, content: 'G2-改过' })
  assert.deepEqual([other.status, other.body.item.version], [200, 2])
  assert.equal((await plugin.call(path, 'PATCH', { version: 2, status: 'active' })).body.item.version, 3)
  assert.match(plugin.prompt('/w'), /G1-核心偏好/)
  assert.equal((await plugin.call(path + '?version=2', 'DELETE')).status, 409)
  assert.equal((await plugin.call(path + '?version=3', 'DELETE')).status, 200)
  assert.equal((await plugin.call(path + '?version=3', 'DELETE')).status, 404)
  assert.doesNotMatch(plugin.prompt('/w'), /G1-/)
  assert.equal((await plugin.call('/product/memory/items', 'POST', { content: 'x'.repeat(501), type: 'user' })).status, 400)
  assert.equal((await plugin.call('/product/memory/items', 'POST', { content: 'x', type: 'bogus' })).status, 400)
  assert.deepEqual((await plugin.call('/product/memory/items')).body.items.map(item => item.content), ['G2-改过'])
})

test('逐条新增：名单里的内容返回 409 且不新增', async t => {
  const home = account(t)
  firstVersion(home)
  const plugin = await boot(t, home)
  const blocked = await plugin.call('/product/memory/items', 'POST', { content: '我偏好用表格汇报N1', type: 'feedback' })
  assert.equal(blocked.status, 409)
  assert.match(blocked.body.error, /不要记住/)
  assert.equal(listItems(home).length, 4)
})

test('逐条新增：同一工作区相同内容返回 200 和已有条目，条目数不变', async t => {
  const home = account(t)
  firstVersion(home)
  const plugin = await boot(t, home)
  const first = await plugin.call('/product/memory/items', 'POST', { content: 'R1-重复', type: 'user', workspace: '/w' })
  assert.equal(first.status, 201)
  const again = await plugin.call('/product/memory/items', 'POST', { content: ' R1-重复 ', type: 'user', workspace: '/w' })
  assert.deepEqual([again.status, again.body.item.id, Object.keys(again.body)], [200, first.body.item.id, ['item']])
  assert.equal((await plugin.call('/product/memory/items', 'POST', { content: 'R1-重复', type: 'user', workspace: '/other' })).status, 201)
  assert.equal((await plugin.call('/product/memory/items', 'POST', { content: 'L1-启用的工作背景', type: 'user' })).status, 200)
  assert.equal(listItems(home).length, 6)
})

test('新记忆模型使用范围和核心偏好字段，不向新条目暴露旧类型', async t => {
  const home = account(t)
  const plugin = await boot(t, home)
  const accountItem = await plugin.call('/product/memory/items', 'POST', { content: '账号级新模型条目 M1' })
  assert.equal(accountItem.status, 201)
  assert.deepEqual([accountItem.body.item.scope, accountItem.body.item.isCore, accountItem.body.item.type], ['account', false, undefined])
  const workspaceItem = await plugin.call('/product/memory/items', 'POST', { content: '工作区新模型条目 M2', scope: 'workspace', workspace: '/w1' })
  assert.equal(workspaceItem.status, 201)
  assert.deepEqual([workspaceItem.body.item.scope, workspaceItem.body.item.isCore, workspaceItem.body.item.type], ['workspace', false, undefined])
  const core = await plugin.call('/product/memory/items', 'POST', { content: '账号级核心偏好 M3', isCore: true })
  assert.equal(core.status, 201)
  assert.deepEqual([core.body.item.scope, core.body.item.isCore, core.body.item.type], ['account', true, undefined])
  await plugin.stop()
  const restarted = await boot(t, home)
  const items = (await restarted.call('/product/memory/items')).body.items
  const retained = items.find(item => item.id === core.body.item.id)
  assert.equal(retained.isCore, true)
  assert.equal(items.find(item => item.id === accountItem.body.item.id).type, undefined)
})
