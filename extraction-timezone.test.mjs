// Automatic extraction (ticket 06): send times are written in the workbench's time zone, which
// the client sends with the session memory policy; without one the Host's zone is used.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { extractionHost, fakeSession, until } from './test-support/extraction-host.mjs'
import { storedPolicy } from './store/policy.mjs'

const PREF = '以后日报都别写总结了，只列今天具体改了哪些地方就行，这个习惯一直保持下去'
const text = call => call.messages.map(message => message.content.map(block => block.text).join('')).join('\n')

async function policyApi(host) {
  host.ctx.sessionPersistence.stat = async id => ({ header: { id, cwd: '/w1' }, eventCount: 0 })
  const { port, secret } = JSON.parse(readFileSync(join(host.home, 'memory/plugin-endpoint.json'), 'utf8'))
  return (id, body) => fetch(`http://127.0.0.1:${port}/product/sessions/${id}/memory-policy`, {
    method: 'PUT', headers: { 'content-type': 'application/json', 'x-memory-plugin-secret': secret }, body: JSON.stringify(body) })
}

test('会话策略带工作台时区时，提取请求按该时区写发送时间，并带上 IANA 名称与 UTC 偏移', async t => {
  const host = await extractionHost(t)
  const put = await policyApi(host)
  const response = await put('session-ny', { enabled: true, timeZone: 'America/New_York' })
  assert.deepEqual([response.status, await response.json()], [200, { enabled: true }])
  assert.equal(storedPolicy(host.home, 'session-ny').timeZone, 'America/New_York')
  fakeSession(host, { id: 'session-ny' }).turn(PREF, '好的', { time: Date.parse('2026-12-04T09:30:00+08:00') })
  await until(() => host.calls.length, '提取请求')
  const input = text(host.calls[0])
  assert.ok(input.includes('时区：America/New_York'), input)
  assert.ok(input.includes('[用户 2026-12-03 20:30 America/New_York UTC-05:00]'), input)
})

test('不是合法 IANA 名称的时区不保存，策略照常写入', async t => {
  const host = await extractionHost(t)
  const put = await policyApi(host)
  for (const timeZone of ['Mars/Olympus', 42, 'x'.repeat(200)]) {
    const response = await put('session-bad', { enabled: false, timeZone })
    assert.equal(response.status, 200)
    assert.deepEqual(storedPolicy(host.home, 'session-bad'), { enabled: false, workspace: '/w1' })
  }
})

test('之后一次不带时区的写入保留已存的时区', async t => {
  const host = await extractionHost(t)
  const put = await policyApi(host)
  await put('session-keep', { enabled: true, timeZone: 'Asia/Tokyo' })
  await put('session-keep', { enabled: false })
  assert.equal(storedPolicy(host.home, 'session-keep').timeZone, 'Asia/Tokyo')
})
