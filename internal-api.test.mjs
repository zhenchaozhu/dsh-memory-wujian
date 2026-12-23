import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { networkInterfaces, tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, readPolicy, storedPolicy } from './index.mjs'
import { hostEffects } from './test-support/host-effects.mjs'

// A Cordis-shaped host exposing only the public services the plugin injects.
async function start(t, sessions = {}) {
  const home = mkdtempSync(join(tmpdir(), 'memory-internal-api-'))
  const effects = hostEffects()
  apply({
    on() {}, logger: { warn() {} }, effect: effects.effect, tools: { register() {} },
    systemPrompt: { section() {}, getSectionOrder: () => 0, context() {}, getContextOrder: () => 0 },
    sessions: { get: id => sessions[id]?.live },
    sessionPersistence: { stat: async id => sessions[id] && { header: { cwd: sessions[id].cwd }, eventCount: sessions[id].events } },
  }, { home })
  await effects.started()
  assert.ok(existsSync(join(home, 'memory/plugin-endpoint.json')), '插件没有启动内部接口')
  t.after(async () => { await effects.stop(); rmSync(home, { recursive: true, force: true }) })
  const endpoint = JSON.parse(readFileSync(join(home, 'memory/plugin-endpoint.json'), 'utf8'))
  const call = (path, { secret = endpoint.secret, method = 'GET', body } = {}) => fetch(`http://127.0.0.1:${endpoint.port}${path}`, {
    method, headers: { 'content-type': 'application/json', ...(secret === null ? {} : { 'x-memory-plugin-secret': secret }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  return { home, endpoint, call }
}

test('内部接口只接受回环地址上持有启动密钥的调用方', async t => {
  const { endpoint, call } = await start(t)
  assert.equal((await call('/product/memory-plugin/status', { secret: null })).status, 401)
  assert.equal((await call('/product/memory-plugin/status', { secret: 'x'.repeat(endpoint.secret.length) })).status, 401)
  const status = await call('/product/memory-plugin/status')
  assert.equal(status.status, 200)
  assert.deepEqual(await status.json(), { uiApiVersion: 1, loaded: true, migration: { state: 'done' },
    usage: { today: { promptTokensNoCache: 0, promptTokensCached: 0, completionTokens: 0, reasoningTokens: 0, total: 0 }, dailyLimit: 100000 },
    consolidation: { canUseModel: false, reason: '没有可用的模型路由' } })
  const lan = Object.values(networkInterfaces()).flat().find(item => item.family === 'IPv4' && !item.internal)
  if (lan) await assert.rejects(fetch(`http://${lan.address}:${endpoint.port}/product/memory-plugin/status`))
})

test('插件停止后撤下端点，载体不会把请求和密钥送到复用该端口的进程', async t => {
  const home = mkdtempSync(join(tmpdir(), 'memory-internal-api-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const effects = hostEffects()
  apply({ on() {}, effect: effects.effect, tools: { register() {} }, systemPrompt: { section() {}, getSectionOrder: () => 0, context() {}, getContextOrder: () => 0 }, sessions: {}, sessionPersistence: {} }, { home })
  await effects.started()
  const endpoint = join(home, 'memory/plugin-endpoint.json')
  assert.ok(existsSync(endpoint))
  await effects.stop()
  assert.equal(existsSync(endpoint), false)
})

test('会话记忆开关经内部接口读取与切换，重新开启时从当前事件序号起算', async t => {
  const { home, call } = await start(t, { s1: { cwd: '/project/a', events: 3, live: { seq: 7 } } })
  const policy = id => '/product/sessions/' + id + '/memory-policy'
  assert.equal((await call(policy('missing'))).status, 404)
  assert.equal((await call(policy('../x'))).status, 404)
  assert.deepEqual(await (await call(policy('s1'))).json(), { enabled: true })
  const off = await call(policy('s1'), { method: 'PUT', body: { enabled: false } })
  assert.deepEqual([off.status, await off.json()], [200, { enabled: false }])
  assert.deepEqual(await (await call(policy('s1'))).json(), { enabled: false })
  assert.deepEqual(readPolicy(home, 's1'), { enabled: false, workspace: '/project/a' })
  assert.equal((await call(policy('s1'), { method: 'PUT', body: { enabled: 'yes' } })).status, 400)
  assert.equal((await call(policy('s1'), { method: 'DELETE' })).status, 405)
  await call(policy('s1'), { method: 'PUT', body: { enabled: true } })
  assert.deepEqual(readPolicy(home, 's1'), { enabled: true, workspace: '/project/a', fromSeq: 7 })
})

test('没有工作目录的会话首次读取开关时也落下开启的策略，对话中的记住不会被拒绝', async t => {
  const { home, call } = await start(t, { s2: { events: 0 } })
  assert.equal(storedPolicy(home, 's2'), undefined)
  assert.deepEqual(await (await call('/product/sessions/s2/memory-policy')).json(), { enabled: true })
  assert.deepEqual(storedPolicy(home, 's2'), { enabled: true })
})
