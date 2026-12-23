// ADR-0006: 预览注入的索引. GET /product/memory/preview?workspace=… answers what a new session in
// that workspace gets in its system prompt: the core preferences and the memory section's text,
// through the same assembly as the request, without recording any use.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../../index.mjs'
import { listItems } from '../../store/memory.mjs'
import { hostEffects } from '../support/host-effects.mjs'

function account(t) {
  const home = mkdtempSync(join(tmpdir(), 'preview-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return home
}

// A Host start as in relevance.test.mjs; `system(cwd)` is the memory section a new session there gets.
async function boot(t, home) {
  const sections = new Map(), effects = hostEffects()
  apply({ on() {}, logger: { warn() {} }, effect: effects.effect, tools: { register() {} },
    systemPrompt: { section: s => sections.set(s.name, s.text), getSectionOrder: () => 0, context() {}, getContextOrder: () => 0 },
    sessions: { get: () => undefined }, sessionPersistence: { stat: async () => undefined } }, { home })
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
  const preview = async workspace => {
    const response = await call('/product/memory/preview' + (workspace ? '?' + new URLSearchParams({ workspace }) : ''))
    assert.equal(response.status, 200, JSON.stringify(response.body))
    return response.body
  }
  const system = cwd => sections.get('dsh-memory-jzt')({ agent: { session: { id: randomUUID(), header: { cwd } } } })
  return { call, add, preview, system }
}

const usage = home => listItems(home).map(({ id, useCount, lastUsedAt }) => ({ id, useCount, lastUsedAt }))

test('预览返回的核心偏好与记忆段落原文，和同一工作区新会话的系统提示里的一致', async t => {
  const home = account(t)
  const { add, preview, system } = await boot(t, home)
  const core = await add({ content: '回答先给结论 P1', type: 'feedback' })
  await add({ content: '日报只列变化 P2', type: 'reference' })
  await add({ content: 'A 项目先灰度 P3', type: 'project', workspace: '/wa' })
  const shown = await preview('/wa')
  assert.equal(shown.enabled, true)
  assert.deepEqual(shown.core, [{ id: core.id, content: '回答先给结论 P1' }])
  assert.deepEqual(shown.domains, [
    { scope: 'workspace', name: '新记忆', count: 1 },
    { scope: 'account', name: '新记忆', count: 1 },
  ], '按需查阅的条数不重复计算已直接带入的偏好，也不返回记忆正文')
  assert.equal(shown.text, system('/wa'))
  assert.match(shown.text, /当前工作区\n- 新记忆 · 1 条/)
  assert.ok(!shown.text.includes('P2') && !shown.text.includes('P3'), '只有导航，没有非核心条目的原文')
})

test('预览不记录使用：前后 use_count 与 last_used_at 不变', async t => {
  const home = account(t)
  const { add, preview } = await boot(t, home)
  await add({ content: '回答先给结论 U1', type: 'feedback' })
  await add({ content: '日报只列变化 U2', type: 'reference' })
  const before = usage(home)
  await preview()
  await preview('/wa')
  assert.deepEqual(usage(home), before)
})

test('绑定工作区 A 的文件在选择工作区 B 或不选工作区时不出现', async t => {
  const home = account(t)
  const { add, preview } = await boot(t, home)
  await add({ content: '日报发项目群 W1', type: 'project', workspace: '/wa' })
  await add({ content: '日报只列变化 W2', type: 'reference' })
  for (const workspace of ['/wb', undefined]) {
    const { text, domains } = await preview(workspace)
    assert.deepEqual(domains, [{ scope: 'account', name: '新记忆', count: 1 }])
    assert.ok(!text.includes('当前工作区'), String(workspace))
    assert.match(text, /账号级\n- 新记忆 · 1 条/)
  }
})

test('总开关关闭时返回空结果并说明原因', async t => {
  const home = account(t)
  const { call, add, preview } = await boot(t, home)
  await add({ content: '回答先给结论 S1', type: 'feedback' })
  await call('/product/memory/settings', 'PUT', { enabled: false })
  const off = await preview()
  assert.deepEqual(off.domains, [])
  assert.deepEqual([off.enabled, off.core, off.text], [false, [], ''])
  assert.match(off.reason, /关闭/)
  assert.equal((await call('/product/memory/preview', 'POST', {})).status, 405)
})
