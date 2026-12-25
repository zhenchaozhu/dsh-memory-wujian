// DeepSeek Harness loads a Client plugin as a lazily materialized ModuleLoader factory.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import vm from 'node:vm'
import { build } from 'vite'

test('构建 DSH Client：ModuleLoader 工厂、React 外部依赖和设置页注册', async t => {
  const outDir = mkdtempSync(join(tmpdir(), 'memory-dsh-client-'))
  t.after(() => rmSync(outDir, { recursive: true, force: true }))
  await build({ configFile: new URL('../dsh-client.config.mjs', import.meta.url).pathname, logLevel: 'silent', build: { outDir, emptyOutDir: true } })
  assert.deepEqual(readdirSync(outDir), ['client.js'])
  const script = readFileSync(join(outDir, 'client.js'), 'utf8')
  assert.match(script, /window\.__ModuleLoader__\.load\(/)
  assert.match(script, /dsh-memory-wujian/)
  assert.match(script, /settings\.section/)
  assert.match(script, /react/)
  assert.doesNotMatch(script, /^\s*(?:import|export)\s/m, '工厂产物不能依赖外部模块语法')

  // Materialize the factory the way the Harness module loader does, then apply it to a
  // minimal Cordis context: the plugin must register the Settings section and its icon.
  let registration
  const sandbox = { console, setTimeout, clearTimeout, setInterval, clearInterval, queueMicrotask }
  sandbox.window = { __ModuleLoader__: { load: entry => { registration = entry } } }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(script, sandbox)
  assert.equal(registration.id, 'dsh-memory-wujian')
  const React = {
    createElement: () => null,
    useRef: value => ({ current: value }),
    useState: initial => [initial, () => {}],
    useEffect: () => {},
  }
  const plugin = registration.factory(id => {
    assert.equal(id, 'react')
    return React
  })
  assert.deepEqual([...plugin.inject].sort(), ['locale', 'slots', 'uiWorkspace'])
  const registered = []
  const ctx = {
    effect: fn => fn(),
    locale: { register: () => () => {}, bind: () => key => key },
    slots: {
      inject: (name, callback) => callback(name),
      register: (options, component) => { registered.push({ options, component }); return () => {} },
    },
  }
  plugin.apply(ctx)
  assert.deepEqual(registered.map(entry => [entry.options.name, entry.options.id, entry.options.order]), [
    ['settings.section', 'dsh-memory-wujian', 500],
    ['settings.section.icon', 'dsh-memory-wujian', 500],
  ])
})
