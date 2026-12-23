// Settings refusals the page can reach are shown to the user as returned, so they name the field
// the way the page does, not by its interface name.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../../index.mjs'
import { hostEffects } from '../support/host-effects.mjs'

async function boot(t) {
  const home = mkdtempSync(join(tmpdir(), 'memory-settings-messages-'))
  const effects = hostEffects()
  apply({ on() {}, logger: { warn() {} }, effect: effects.effect, tools: { register() {} },
    systemPrompt: { section() {}, getSectionOrder: () => 0, context() {}, getContextOrder: () => 0 },
    sessions: { get: () => undefined }, sessionPersistence: { stat: async () => undefined } }, { home })
  await effects.started()
  t.after(async () => { await effects.stop(); rmSync(home, { recursive: true, force: true }) })
  const endpoint = JSON.parse(readFileSync(join(home, 'memory/plugin-endpoint.json'), 'utf8'))
  return async body => {
    const response = await fetch(`http://127.0.0.1:${endpoint.port}/product/memory/settings`, { method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-memory-plugin-secret': endpoint.secret }, body: JSON.stringify(body) })
    return [response.status, (await response.json()).error]
  }
}

test('页面能触发的设置校验错误用页面上的字段名，不带接口字段名', async t => {
  const save = await boot(t)
  const cases = [
    [{ provider: 'aux-p' }, '辅助模型的提供方和名称要同时填写或同时清空。'],
    [{ provider: ' ', model: 'm' }, '辅助模型提供方不能是空白，最长 200 个字符。'],
    [{ provider: 'p', model: 'x'.repeat(201) }, '辅助模型名称不能是空白，最长 200 个字符。'],
    [{ dailyLimit: -1 }, '每日用量上限必须是不小于 0 的整数。'],
    [{ dailyLimit: 1.5 }, '每日用量上限必须是不小于 0 的整数。'],
    [{ idleMs: 500 }, '空闲时间必须在 1 秒到 24 天之间。'],
    [{ consolidationWindow: { start: '25:00', end: '09:00', weekends: true } }, '整理时段的开始和结束时间格式应为 HH:mm。'],
    [{ consolidationTime: '24:00' }, '每日时间格式应为 HH:mm。'],
    [{ consolidationTime: '3:00' }, '每日时间格式应为 HH:mm。'],
    [{ autoConsolidation: 'yes' }, '自动整理只能是开启或关闭。'],
  ]
  for (const [body, error] of cases) assert.deepEqual(await save(body), [400, error], JSON.stringify(body).slice(0, 80))
})
