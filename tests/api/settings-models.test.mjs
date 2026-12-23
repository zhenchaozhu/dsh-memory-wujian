// The models the settings page offers for the auxiliary requests: GET /product/memory/settings?models=1
// adds `models`, grouped by provider, from the injected llm service; without the parameter the
// settings answer is as before and no provider is asked.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../../index.mjs'
import { hostEffects } from '../support/host-effects.mjs'

const catalog = () => import('../../api/model-catalog.mjs')

/** An llm service like DSH's: `listProviders()` holds the registered routes, the directory also a dormant one. */
function fakeLlm(lists) {
  const asked = []
  return {
    asked,
    prepareCall() {},
    listProviders: () => Object.keys(lists).map(id => ({ id, name: `${id} 名称` })),
    listConfigurableProviders: () => [...Object.keys(lists), 'dormant'].map(provider => ({ provider, displayName: provider, settingsNs: 'x', settingsPath: [] })),
    listModels: async provider => { asked.push(provider); if (!(provider in lists)) throw new Error(`no adapter registered for provider "${provider}"`); return lists[provider]() },
  }
}
const model = (provider, id, extra = {}) => ({ provider, id, name: `${id} 显示名`, ...extra })

async function boot(t, llm) {
  const home = mkdtempSync(join(tmpdir(), 'memory-settings-models-'))
  const effects = hostEffects(), warnings = []
  apply({ on() {}, logger: { warn: message => warnings.push(String(message)) }, effect: effects.effect, tools: { register() {} }, llm,
    systemPrompt: { section() {}, getSectionOrder: () => 0, context() {}, getContextOrder: () => 0 },
    sessions: { get: () => undefined }, sessionPersistence: { stat: async () => undefined } }, { home })
  await effects.started()
  t.after(async () => { await effects.stop(); rmSync(home, { recursive: true, force: true }) })
  const endpoint = JSON.parse(readFileSync(join(home, 'memory/plugin-endpoint.json'), 'utf8'))
  const call = async path => {
    const response = await fetch(`http://127.0.0.1:${endpoint.port}${path}`, { headers: { 'x-memory-plugin-secret': endpoint.secret } })
    return { status: response.status, body: await response.json() }
  }
  return { call, warnings }
}

test('settings?models=1 额外返回按提供方分组的模型，只含名字和 id；出错和没有模型的提供方跳过，未注册的提供方不列', async t => {
  const llm = fakeLlm({
    alpha: () => [model('alpha', 'a1', { description: '说明', badge: { text: 'New', tone: 'info' }, baseURL: 'http://secret.example', apiKey: 'sk-x' }), model('alpha', 'a2')],
    broken: () => { throw new Error('401 unauthorized') },
    empty: () => [],
    beta: () => [model('beta', 'b1')],
  })
  const { call } = await boot(t, llm)
  const plain = (await call('/product/memory/settings')).body
  const { status, body } = await call('/product/memory/settings?models=1')
  assert.equal(status, 200)
  assert.deepEqual(body.models, [
    { provider: 'alpha', name: 'alpha 名称', models: [{ id: 'a1', name: 'a1 显示名' }, { id: 'a2', name: 'a2 显示名' }] },
    { provider: 'beta', name: 'beta 名称', models: [{ id: 'b1', name: 'b1 显示名' }] },
  ])
  const { models, ...rest } = body
  assert.deepEqual(rest, plain)
  assert.ok(!JSON.stringify(body).includes('secret.example') && !JSON.stringify(body).includes('sk-x'))
  assert.ok(!llm.asked.includes('dormant'))
})

test('不带 models=1 时设置接口的返回与原来一致，也不去列模型', async t => {
  const llm = fakeLlm({ alpha: () => [model('alpha', 'a1')] })
  const { call } = await boot(t, llm)
  for (const path of ['/product/memory/settings', '/product/memory/settings?models=0']) {
    const { body } = await call(path)
    assert.equal('models' in body, false, path)
    assert.deepEqual(Object.keys(body).sort(), ['autoConsolidation', 'consolidationTime', 'consolidationWindow', 'dailyLimit', 'enabled', 'idleMs', 'mode', 'model', 'provider', 'usage'])
  }
  assert.deepEqual(llm.asked, [])
})

test('拿不到 llm 服务或列不出提供方时 models 为空列表，设置照常返回', async t => {
  const { call } = await boot(t, { prepareCall() {}, listProviders: () => { throw new Error('registry gone') }, listModels: async () => [] })
  const { status, body } = await call('/product/memory/settings?models=1')
  assert.equal(status, 200)
  assert.deepEqual(body.models, [])
  assert.equal(body.dailyLimit, 100000)
  assert.deepEqual(await (await catalog()).modelCatalog(undefined), [])
})

test('每个提供方的 listModels 有超时（默认 3 秒）：超时或出错的提供方跳过，其余照常返回', async t => {
  const { modelCatalog, MODEL_LIST_TIMEOUT_MS } = await catalog()
  assert.equal(MODEL_LIST_TIMEOUT_MS, 3000)
  const llm = fakeLlm({
    slow: () => new Promise(() => {}),
    late: () => new Promise((_, fail) => setTimeout(() => fail(new Error('too late')), 80)),
    broken: async () => { throw new Error('boom') },
    ok: () => [model('ok', 'm1')],
  })
  const started = Date.now()
  assert.deepEqual(await modelCatalog(llm, { timeoutMs: 30 }), [{ provider: 'ok', name: 'ok 名称', models: [{ id: 'm1', name: 'm1 显示名' }] }])
  assert.ok(Date.now() - started < 1000, '等待不超过超时')
  await new Promise(done => setTimeout(done, 100))
})
