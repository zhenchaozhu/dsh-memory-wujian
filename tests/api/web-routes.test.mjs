import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mountMemoryWeb } from '../../api/server.mjs'
import { closeStore, openStore } from '../../store/db.mjs'

// Cordis-shaped context: `inject` runs the callback with the webServer scope.
function host(routes, removals = []) {
  const disposers = []
  const scope = {
    webServer: { register: route => { routes.push(route); return () => removals.push(route.path) } },
    effect: fn => { disposers.push(fn()) },
  }
  const ctx = { inject: (deps, callback) => callback(scope) }
  return { ctx, disposers }
}

test('在 DSH Web 服务上注册设置页需要的记忆接口', () => {
  const routes = []
  const { ctx } = host(routes)
  mountMemoryWeb(ctx, '/tmp/memory-web-routes', {})
  assert.deepEqual(routes.map(route => [route.kind, route.path]), [
    ['exact', '/product/memory-plugin/status'],
    ['prefix', '/product/memory'],
  ])
  assert.ok(routes.every(route => route.auth === 'required'), '路由要求 WebServer 认证')
})

test('DSH 的记忆接口只接受账号所有者', async () => {
  const routes = []
  const { ctx } = host(routes)
  mountMemoryWeb(ctx, '/tmp/memory-web-routes', {})
  for (const route of routes) {
    for (const peer of [undefined, { principal: { kind: 'viewer' } }]) {
      let status, body
      const response = {
        writeHead: value => { status = value },
        end: value => { body = JSON.parse(value) },
      }
      await route.handler({ url: route.path, method: 'GET' }, response, peer)
      assert.equal(status, 403)
      assert.equal(body.error, '仅账号所有者可以访问长期记忆。')
    }
  }
})

test('账号所有者通过 DSH 路由读取状态和设置', async t => {
  const home = mkdtempSync(join(tmpdir(), 'memory-web-routes-'))
  t.after(() => {
    closeStore(home)
    rmSync(home, { recursive: true, force: true })
  })
  openStore(home, { retry: true })
  const routes = []
  const { ctx } = host(routes)
  mountMemoryWeb(ctx, home, { now: () => new Date() })
  const call = async (route, url = route.path) => {
    let status, body
    const response = {
      writeHead: value => { status = value },
      end: value => { body = JSON.parse(value) },
    }
    await route.handler({ method: 'GET', url, headers: {} }, response, { principal: { kind: 'owner' } })
    return { status, body }
  }
  const status = await call(routes.find(route => route.path === '/product/memory-plugin/status'))
  assert.equal(status.status, 200)
  assert.equal(status.body.loaded, true)
  const settings = await call(routes.find(route => route.path === '/product/memory'), '/product/memory/settings')
  assert.equal(settings.status, 200)
  assert.equal(settings.body.enabled, true)
})

test('卸载作用域时撤下全部记忆路由', () => {
  const routes = []
  const removals = []
  const { ctx, disposers } = host(routes, removals)
  mountMemoryWeb(ctx, '/tmp/memory-web-routes', {})
  assert.equal(routes.length, 2)
  disposers[0]()
  assert.deepEqual(removals.sort(), ['/product/memory', '/product/memory-plugin/status'])
})
