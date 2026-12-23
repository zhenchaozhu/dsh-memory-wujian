import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import * as plugin from '../../index.mjs'
import { searchMemories } from '../../store/search.mjs'
import { hostEffects } from '../support/host-effects.mjs'

const count = (text, marker) => text.split(marker).length - 1
const key = id => createHash('sha256').update(id).digest('hex')
const put = (home, path, value) => {
  mkdirSync(dirname(join(home, path)), { recursive: true })
  writeFileSync(join(home, path), typeof value === 'string' ? value : JSON.stringify(value))
}

// The plugin started on a Cordis-shaped host that also offers the DSH tool registry.
// `prepare` lays out the account directory before the start (e.g. a first-version layout).
async function boot(t, prepare) {
  const home = mkdtempSync(join(tmpdir(), 'memory-tool-'))
  prepare?.(home)
  let render; const effects = hostEffects(), tools = [], warnings = []
  plugin.apply({ on() {}, logger: { warn: message => warnings.push(String(message)) }, effect: effects.effect,
    systemPrompt: { section: s => { if (s.name === 'dsh-memory-jzt') render = s.text }, getSectionOrder: () => 0, context() {}, getContextOrder: () => 0 },
    tools: { register: (definition, options = {}) => { tools.push({ definition, options }); return () => {} } },
    sessions: { get: () => undefined }, sessionPersistence: { stat: async () => undefined } }, { home })
  await effects.started()
  t.after(async () => { await effects.stop(); rmSync(home, { recursive: true, force: true }) })
  const endpoint = JSON.parse(readFileSync(join(home, 'memory/plugin-endpoint.json'), 'utf8'))
  const call = async (path, method = 'GET', body) => {
    const response = await fetch(`http://127.0.0.1:${endpoint.port}${path}`, { method,
      headers: { 'content-type': 'application/json', 'x-memory-plugin-secret': endpoint.secret },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
    return { status: response.status, body: await response.json() }
  }
  const tool = tools.find(entry => entry.definition.name === 'memory')
  const agent = (id, cwd = '/w1') => ({ session: { id, header: { cwd } } })
  const visible = (id, cwd) => tool.options.when({ agent: agent(id, cwd), modelSelection: {}, signal: new AbortController().signal })
  // A call as the executor makes it, plus what the model and the conversation notice receive.
  const run = async (id, args, cwd) => {
    const value = await tool.definition.execute(args, { callId: 'c', name: 'memory', arguments: args, agent: agent(id, cwd), signal: new AbortController().signal })
    return { value, text: tool.definition.output.render(args, value).map(block => block.text).join(''), meta: tool.definition.output.presentationMeta?.(args, value) }
  }
  const prompt = (cwd, id = 'next') => render({ agent: agent(id, cwd) })
  const texts = async () => (await call('/product/memory/items')).body.items.map(item => item.content)
  return { home, tool, visible, run, prompt, call, texts, warnings }
}

test('插件注册记忆工具，说明包含读取、搜索、保存、更新、忘记，并声明需要工具注册表', async t => {
  assert.ok(plugin.inject.includes('tools'))
  const { tool } = await boot(t)
  assert.ok(tool, '没有注册名为 memory 的工具')
  for (const word of ['读取', '搜索', '保存', '更新', '忘记']) assert.match(tool.definition.description, new RegExp(word))
  assert.deepEqual(tool.definition.parameters.properties.action.enum, ['read', 'search', 'save', 'update', 'forget'])
  assert.equal(typeof tool.options.when, 'function', '关闭记忆的会话要靠条件注册隐藏工具')
})

test('保存后下一个会话带入该条，结果与提示数据指向新条目', async t => {
  const m = await boot(t)
  plugin.writePolicy(m.home, 'S', true, '/w1')
  assert.equal(await m.visible('S'), true)
  const saved = await m.run('S', { action: 'save', content: '用户要求以后都用表格汇报 M30', type: 'feedback' })
  assert.equal(saved.value.status, 'saved')
  assert.deepEqual([saved.value.item.scope, saved.value.item.isCore, saved.value.item.origin, saved.value.item.source], ['account', true, 'conversation', 'S'])
  assert.deepEqual(saved.meta, { action: 'save', status: 'saved', items: [{ id: saved.value.item.id, content: '用户要求以后都用表格汇报 M30' }] })
  assert.match(saved.text, /M30/)
  assert.equal(count(m.prompt('/elsewhere'), 'M30'), 1)
  const [item] = (await m.call('/product/memory/items')).body.items
  assert.deepEqual([item.id, item.origin, item.source, item.workspace], [saved.value.item.id, 'conversation', 'S', null])
})

test('“这个项目”的保存绑定会话策略里的工作区，只在该工作区的会话中出现', async t => {
  const m = await boot(t)
  plugin.writePolicy(m.home, 'S', true, '/w1')
  const saved = await m.run('S', { action: 'save', content: '这个项目的提交信息都用英文 M34', type: 'project', projectScoped: true }, '/w1')
  assert.equal(saved.value.item.workspace, '/w1')
  // A project item is never a core preference (spec: core preferences are account-level); it is
  // found, and so brought in through the working set, only in its own workspace.
  const found = workspace => searchMemories(m.home, { query: '提交信息', workspace, limit: 8 }).map(item => item.content)
  assert.deepEqual([found('/w1'), found('/w2')], [['这个项目的提交信息都用英文 M34'], []])
  assert.equal(count(m.prompt('/w1'), 'M34'), 0)
})

test('忘记命中两条时只返回候选、两条都保留；按 id 确认后删除并进入不要记住名单', async t => {
  const m = await boot(t)
  plugin.writePolicy(m.home, 'S', true, '/w1')
  const d1 = (await m.run('S', { action: 'save', content: '用户在财务部门工作 D1', type: 'user' })).value.item
  await m.run('S', { action: 'save', content: '用户以前在销售部门 D2', type: 'user' })
  const asked = await m.run('S', { action: 'forget', query: '部门' })
  assert.equal(asked.value.status, 'needs_confirmation')
  assert.deepEqual(asked.value.candidates.map(item => item.content).sort(), ['用户以前在销售部门 D2', '用户在财务部门工作 D1'])
  assert.deepEqual(asked.meta.items, [])
  assert.deepEqual((await m.texts()).sort(), ['用户以前在销售部门 D2', '用户在财务部门工作 D1'])
  const confirmed = await m.run('S', { action: 'forget', id: d1.id })
  assert.equal(confirmed.value.status, 'deleted')
  assert.deepEqual(confirmed.meta, { action: 'forget', status: 'deleted', items: [{ id: d1.id, content: '用户在财务部门工作 D1' }] })
  assert.deepEqual(await m.texts(), ['用户以前在销售部门 D2'])
  // The name list is not shown anywhere; an item with the forgotten text is refused.
  assert.equal((await m.call('/product/memory/items', 'POST', { content: '用户在财务部门工作 D1', type: 'user' })).status, 409)
  assert.equal(count(m.prompt('/w1'), 'D1'), 0)
})

test('忘记只命中一条时直接删除；没有命中时什么也不删', async t => {
  const m = await boot(t)
  plugin.writePolicy(m.home, 'S', true, '/w1')
  await m.run('S', { action: 'save', content: '用户喜欢喝咖啡 M33', type: 'user' })
  assert.equal((await m.run('S', { action: 'forget', query: '咖啡' })).value.status, 'deleted')
  assert.deepEqual(await m.texts(), [])
  assert.equal((await m.run('S', { action: 'forget', query: '咖啡' })).value.status, 'not_found')
})

test('忘记的关键词只有部分命中唯一一条时不直接删除，交给用户确认', async t => {
  const m = await boot(t)
  plugin.writePolicy(m.home, 'S', true, '/w1')
  await m.run('S', { action: 'save', content: '用户喜欢用表格汇报 T1', type: 'feedback' })
  // The coffee item is already gone; "喜欢" alone matches an unrelated item, which must survive.
  const asked = await m.run('S', { action: 'forget', query: '喜欢喝咖啡' })
  assert.equal(asked.value.status, 'needs_confirmation')
  assert.deepEqual(asked.value.candidates.map(item => item.content), ['用户喜欢用表格汇报 T1'])
  assert.deepEqual(asked.meta.items, [])
  assert.deepEqual(await m.texts(), ['用户喜欢用表格汇报 T1'])
})

test('更新替换旧内容，版本不一致时拒绝且不覆盖', async t => {
  const m = await boot(t)
  plugin.writePolicy(m.home, 'S', true, '/w1')
  const old = (await m.run('S', { action: 'save', content: '汇报用列表 M35', type: 'feedback' })).value.item
  const updated = await m.run('S', { action: 'update', id: old.id, content: '汇报改用表格 M36' })
  assert.deepEqual([updated.value.status, updated.value.item.version], ['updated', 2])
  assert.equal(updated.meta.status, 'updated')
  assert.deepEqual([count(m.prompt('/w1'), 'M36'), count(m.prompt('/w1'), 'M35')], [1, 0])
  await assert.rejects(m.run('S', { action: 'update', id: old.id, version: 1, content: '过时的修改' }), /已被修改/)
  assert.deepEqual(await m.texts(), ['汇报改用表格 M36'])
})

test('搜索只返回本工作区可见的领域文件：路径、领域名和命中条数，不含原文（ADR-0006）', async t => {
  const m = await boot(t)
  plugin.writePolicy(m.home, 'S0', true, '/w1')
  plugin.writePolicy(m.home, 'S9', true, '/w9')
  await m.run('S0', { action: 'save', content: '日报只列变化 K1', type: 'reference' })
  await m.run('S9', { action: 'save', content: '日报写在别的项目 K9', type: 'project', projectScoped: true }, '/w9')
  plugin.writePolicy(m.home, 'S', true, '/w1')
  const found = await m.run('S', { action: 'search', query: '日报' })
  assert.equal(found.value.status, 'found')
  assert.deepEqual(found.value.files, [{ path: 'account/_inbox.md', domain: '新记忆', topics: ['新记忆'], hits: 1 }])
  assert.doesNotMatch(found.text, /K1|K9/, '不含原文，也没有其他工作区的条目')
  assert.deepEqual(found.meta.items, [])
})

// Project files as the 0.5.0 archive kept them: <home>/memory/projects/<sha256(cwd)>/[documents/]<uuid>.md.
const projectFile = (home, cwd, name, text) => put(home, join('memory/projects', key(cwd), name), text)
const documentText = (title, body, source = 'doc-src') => ['---', JSON.stringify({ kind: 'procedure', sourceSessionId: source }), '---', '# ' + title, '', body, ''].join('\n')
const DOC = '0b6c1f9e-2222-4a5b-8c7d-0000000000d1', HANDOFF = '0b6c1f9e-1111-4a5b-8c7d-0000000000a1'

test('搜索结果只有记忆、没有 projectArchive 字段，工作区里的旧档案与交接文件不被带出；工具说明不提档案与交接（ADR-0004）', async t => {
  const m = await boot(t)
  plugin.writePolicy(m.home, 'S0', true, '/w1')
  await m.run('S0', { action: 'save', content: '日报只列变化 K1', type: 'reference' })
  projectFile(m.home, '/w1', `documents/${DOC}.md`, documentText('日报规范 AR1', '日报只写改动 AR1 正文'))
  projectFile(m.home, '/w1', `${HANDOFF}.md`, ['---', JSON.stringify({ id: HANDOFF, kind: 'chat', sourceSessionId: 'old-source' }), '---',
    '# 日报核对 AR2', '', '## 已完成', '> 核到第 7 行', '', '## 待办', '> 待核第 8 行', ''].join('\n'))
  plugin.writePolicy(m.home, 'S', true, '/w1')
  const found = await m.run('S', { action: 'search', query: '日报' })
  assert.equal(found.value.status, 'found')
  assert.deepEqual(found.value.files.map(file => file.path), ['account/_inbox.md'], '记忆结果里只有记忆文件')
  assert.ok(!('projectArchive' in found.value), '搜索结果仍带 projectArchive')
  assert.doesNotMatch(found.text, /AR1|AR2|projectArchive/)
  // Nothing in memory, a match only in the old files: nothing is found.
  assert.deepEqual((await m.run('S', { action: 'search', query: '核对' })).value, { status: 'not_found', files: [] })
  assert.doesNotMatch(m.tool.definition.description, /档案|projectArchive|交接|handoff/)
  // The search is refused while memory is off for the session or for the account, and back once it is on again.
  plugin.writePolicy(m.home, 'S', false, '/w1')
  await assert.rejects(m.run('S', { action: 'search', query: '日报' }), /未启用/)
  plugin.writePolicy(m.home, 'S', true, '/w1')
  await m.call('/product/memory/settings', 'PUT', { enabled: false })
  await assert.rejects(m.run('S', { action: 'search', query: '日报' }), /未启用/)
  await m.call('/product/memory/settings', 'PUT', { enabled: true })
  assert.deepEqual((await m.run('S', { action: 'search', query: '日报' })).value.files.map(file => file.hits), [1])
})

test('关闭记忆的会话看不到工具，直接执行也被拒绝且库中不增不减', async t => {
  const m = await boot(t)
  plugin.writePolicy(m.home, 'on', true, '/w1')
  await m.run('on', { action: 'save', content: '保留的条目 KF', type: 'user' })
  plugin.writePolicy(m.home, 'off', false, '/w1')
  assert.equal(await m.visible('off'), false)
  await assert.rejects(m.run('off', { action: 'save', content: '不该写入 M37', type: 'user' }), /未启用/)
  await assert.rejects(m.run('off', { action: 'forget', query: 'KF' }), /未启用/)
  assert.deepEqual(await m.texts(), ['保留的条目 KF'])
  // The policy is read at execution, so a session switched off after the step started is refused too.
  plugin.writePolicy(m.home, 'on', false, '/w1')
  await assert.rejects(m.run('on', { action: 'search', query: 'KF' }), /未启用/)
  await m.call('/product/memory/settings', 'PUT', { enabled: false })
  plugin.writePolicy(m.home, 'on', true, '/w1')
  assert.equal(await m.visible('on'), false, '长期记忆总开关关闭时也不提供工具')
})

test('保存失败返回错误，不形成条目', async t => {
  const m = await boot(t)
  plugin.writePolicy(m.home, 'S', true, '/w1')
  await assert.rejects(m.run('S', { action: 'save', content: 'KL'.repeat(251), type: 'user' }), /500/)
  const noType = await m.run('S', { action: 'save', content: '不再需要选择类型' })
  assert.deepEqual([noType.value.item.type, noType.value.item.isCore], [undefined, true])
  await assert.rejects(m.run('S', { action: 'drop' }), /action/)
  assert.deepEqual(await m.texts(), ['不再需要选择类型'])
})

// Once the credential literal is gone, a bare "remember this" request, in Chinese or English and
// however it is phrased, has nothing left worth a memory; mixed content keeps its independent fact.
test('删除凭据后只剩记住请求或格式包装时不形成记忆，混合内容保留独立事实', async t => {
  const m = await boot(t)
  plugin.writePolicy(m.home, 'S', true, '/w1')
  const secret = 'zz-synthetic-' + Date.now()
  for (const content of [`记住 password=${secret}`, `帮我记住这个：password=${secret}`, `记住一下，password=${secret}`,
    `please remember: password=${secret}`, `remember this: password=${secret}`, `can you remember password=${secret} for me`,
    `记得 password=${secret}`, `帮我存一下 password=${secret}`, `{"password":"${secret}"}`]) {
    await assert.rejects(m.run('S', { action: 'save', type: 'project', content }), content)
  }
  const mixed = await m.run('S', { action: 'save', type: 'project', content: `项目使用环境变量 DB_PASSWORD\npassword=${secret}` })
  assert.equal(mixed.value.item.content, '项目使用环境变量 DB_PASSWORD')
  assert.deepEqual(await m.texts(), ['项目使用环境变量 DB_PASSWORD'])
})

test('兼容接口不再按对话文本识别记住或忘记', async t => {
  const m = await boot(t)
  plugin.writePolicy(m.home, 'S', true, '/w1')
  // The whole-document interface is gone, so nothing reads conversation text into memory.
  const said = await m.call('/product/memory', 'PUT', { prompt: '记住：这个项目的日报只列变化 M1', sessionId: 'S', revision: 0 })
  assert.equal(said.status, 404)
  assert.deepEqual(await m.texts(), [])
})

test('保存与“不要记住”名单逐字相同的内容被拒绝，库里不新增，也没有“已记住”提示', async t => {
  const m = await boot(t)
  plugin.writePolicy(m.home, 'S', true, '/w1')
  const d1 = (await m.run('S', { action: 'save', content: '用户在财务部门工作 B1', type: 'user' })).value.item
  await m.run('S', { action: 'forget', id: d1.id })
  let meta
  await assert.rejects(m.run('S', { action: 'save', content: '  用户在财务部门工作 B1 ', type: 'user' }).then(result => { meta = result.meta }), /不要记住/)
  assert.equal(meta, undefined)
  assert.deepEqual(await m.texts(), [])
  assert.equal(count(m.prompt('/w1'), 'B1'), 0)
})

test('首版账号升级后，名单里的内容经工具保存仍被拒绝', async t => {
  const m = await boot(t, home => put(home, 'memory/entries.json', { version: 1, revision: 3,
    memory: { enabled: true, mode: 'auto', blocked: ['我偏好用表格汇报N1'], items: [{ id: 'l1', text: 'L1-工作背景', enabled: true }] } }))
  plugin.writePolicy(m.home, 'S', true, '/w1')
  await assert.rejects(m.run('S', { action: 'save', content: '我偏好用表格汇报N1', type: 'feedback' }), /不要记住/)
  assert.deepEqual(await m.texts(), ['L1-工作背景'])
})

test('同一工作区重复保存相同内容返回已有条目，不新增', async t => {
  const m = await boot(t)
  plugin.writePolicy(m.home, 'S', true, '/w1')
  const first = (await m.run('S', { action: 'save', content: '日报只列变化 E1', type: 'reference' })).value.item
  const again = await m.run('S', { action: 'save', content: '日报只列变化 E1', type: 'reference' })
  assert.deepEqual([again.value.status, again.value.item.id], ['exists', first.id])
  assert.deepEqual(again.meta, { action: 'save', status: 'exists', items: [{ id: first.id, content: '日报只列变化 E1' }] })
  assert.deepEqual(await m.texts(), ['日报只列变化 E1'])
})

test('迁移失败且会话的首版策略文件损坏时，工具条件返回 false 而不抛错', async t => {
  const m = await boot(t, home => {
    put(home, 'memory/entries.json', '{ not json')
    put(home, `memory/session-policies/${key('S')}.json`, '{ broken policy')
  })
  assert.equal(await m.visible('S'), false)
  assert.ok(m.warnings.some(message => /记忆工具/.test(message)), '应记一条固定文案的警告')
  // The Host log also has the migration failure, in the import's fixed wording; neither quotes the file.
  assert.ok(m.warnings.every(message => !/broken policy/.test(message)), '警告不带文件原文')
  assert.ok(m.warnings.filter(message => /记忆工具/.test(message)).every(message => !/JSON/.test(message)), '工具的警告不带原始错误')
  await assert.rejects(m.run('S', { action: 'search', query: 'x' }))
})
