// Pending items (待确认) on the internal API, for the settings page (ticket 11): the list pairs each
// pending item with the pinned item it would replace; resolving keeps the original or replaces its
// content with the pending one, in one transaction, against the original's version.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../../index.mjs'
import { createItem } from '../../store/memory.mjs'
import { database } from '../../store/db.mjs'
import { hostEffects } from '../support/host-effects.mjs'

async function boot(t) {
  const home = mkdtempSync(join(tmpdir(), 'memory-pending-api-'))
  let render; const effects = hostEffects()
  apply({ on() {}, logger: { warn() {} }, effect: effects.effect, tools: { register() {} },
    systemPrompt: { section: s => { if (s.name === 'dsh-memory-jzt') render = s.text }, getSectionOrder: () => 0, context() {}, getContextOrder: () => 0 },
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
  const items = async () => (await call('/product/memory/items')).body.items
  // A pinned item P and, as extraction would write it, a pending item that would replace it.
  async function conflict(marker) {
    const original = (await call('/product/memory/items', 'POST', { content: `汇报用列表 ${marker}A`, type: 'feedback' })).body.item
    const pending = createItem(home, { content: `汇报用表格 ${marker}B`, type: 'reference', durability: 'temporary', expiresAt: '2099-01-01T00:00:00.000Z' },
      { origin: 'auto', source: 's1', pendingOf: original.id }).item
    return { original, pending }
  }
  const prompt = () => render({ agent: { session: { id: 's', header: { cwd: '/w' } } } })
  return { home, call, items, conflict, prompt }
}
const resolve = (call, id, body) => call(`/product/memory/pending/${id}/resolve`, 'POST', body)

test('待确认列表：每条带上它要替换的原条目，新的在前；处理前不进提示、不在记忆列表中', async t => {
  const { call, items, conflict, prompt } = await boot(t)
  const first = await conflict('P1'), second = await conflict('P2')
  const { status, body } = await call('/product/memory/pending')
  assert.equal(status, 200)
  assert.deepEqual(body.items.map(entry => [entry.pending.content, entry.original.content]),
    [['汇报用表格 P2B', '汇报用列表 P2A'], ['汇报用表格 P1B', '汇报用列表 P1A']])
  assert.deepEqual(body.items[1], { pending: first.pending, original: first.original })
  assert.ok(second.pending.status === 'pending')
  assert.ok(!(await items()).some(item => item.content.includes('B')))
  assert.doesNotMatch(prompt(), /P1B|P2B/)
  assert.match(prompt(), /P1A/)
})

test('保留原记忆：删除待确认条目，原条目不变', async t => {
  const { call, items, conflict, prompt } = await boot(t)
  const { original, pending } = await conflict('K')
  const kept = await resolve(call, pending.id, { choice: 'keep', version: original.version })
  assert.deepEqual([kept.status, kept.body.item], [200, original])
  assert.deepEqual((await call('/product/memory/pending')).body.items, [])
  assert.deepEqual((await items()).map(item => item.content), ['汇报用列表 KA'])
  assert.doesNotMatch(prompt(), /KB/)
})

test('改用新内容：原条目的内容、类型、有效期改为新内容，仍是 pinned，版本加一；待确认条目删除', async t => {
  const { call, items, conflict, prompt } = await boot(t)
  const { original, pending } = await conflict('R')
  const replaced = await resolve(call, pending.id, { choice: 'replace', version: original.version })
  assert.equal(replaced.status, 200)
  const item = replaced.body.item
  assert.deepEqual([item.id, item.content, item.type, item.durability, item.expiresAt, item.pinned, item.version, item.status],
    [original.id, '汇报用表格 RB', 'reference', 'temporary', '2099-01-01T00:00:00.000Z', true, original.version + 1, 'active'])
  assert.deepEqual((await call('/product/memory/pending')).body.items, [])
  assert.deepEqual((await items()).map(entry => [entry.id, entry.content]), [[original.id, '汇报用表格 RB']])
  assert.match(prompt() + JSON.stringify((await call('/product/memory/items?q=RB')).body.items), /RB/)
})

test('原条目已在别处修改时返回 409，什么都不写；待确认条目或原条目不存在时返回 404', async t => {
  const { call, items, conflict } = await boot(t)
  const { original, pending } = await conflict('C')
  const edited = (await call(`/product/memory/items/${original.id}`, 'PATCH', { content: '汇报用列表 CA2', version: original.version })).body.item
  for (const choice of ['keep', 'replace']) {
    const stale = await resolve(call, pending.id, { choice, version: original.version })
    assert.deepEqual([stale.status, stale.body.version], [409, edited.version])
  }
  assert.equal((await call('/product/memory/pending')).body.items.length, 1)
  assert.deepEqual((await items()).map(item => item.content), ['汇报用列表 CA2'])
  assert.equal((await resolve(call, 'missing', { choice: 'keep', version: 1 })).status, 404)
  const kept = await resolve(call, pending.id, { choice: 'keep', version: edited.version })
  assert.equal(kept.status, 200)
  assert.equal((await resolve(call, pending.id, { choice: 'keep', version: edited.version })).status, 404, '已处理的待确认条目')
  const orphan = await conflict('O')
  await call(`/product/memory/items/${orphan.original.id}?version=${orphan.original.version}`, 'DELETE')
  assert.equal((await resolve(call, orphan.pending.id, { choice: 'replace', version: orphan.original.version })).status, 404, '原条目已忘记')
})

test('忘记原条目时，挂在它上面的待确认条目一起删除：列表里没有它，处理和按 id 删除都返回 404；别的待确认条目不受影响', async t => {
  const { call, conflict } = await boot(t)
  const gone = await conflict('F'), other = await conflict('G')
  const forgot = await call(`/product/memory/items/${gone.original.id}?version=${gone.original.version}`, 'DELETE')
  assert.equal(forgot.status, 200)
  assert.deepEqual((await call('/product/memory/pending')).body.items.map(entry => entry.pending.id), [other.pending.id])
  assert.equal((await resolve(call, gone.pending.id, { choice: 'keep', version: gone.original.version })).status, 404)
  assert.equal((await call(`/product/memory/items/${gone.pending.id}?version=${gone.pending.version}`, 'DELETE')).status, 404, '待确认条目本身也已删除')
  assert.equal((await resolve(call, other.pending.id, { choice: 'keep', version: other.original.version })).status, 200)
})

test('待确认条目不能经 PATCH 改动或直接生效，只能在待确认视图处理：返回 409，什么都不写', async t => {
  const { call, items, conflict, prompt } = await boot(t)
  const { original, pending } = await conflict('W')
  for (const change of [{ status: 'active' }, { content: '汇报用表格 WB2' }, { status: 'disabled' }]) {
    const refused = await call(`/product/memory/items/${pending.id}`, 'PATCH', { ...change, version: pending.version })
    assert.equal(refused.status, 409, JSON.stringify(change))
    assert.match(refused.body.error, /待确认/)
  }
  assert.deepEqual((await call('/product/memory/pending')).body.items, [{ pending, original }])
  assert.deepEqual((await items()).map(item => item.content), ['汇报用列表 WA'])
  assert.doesNotMatch(prompt(), /WB/)
})

test('选择或版本无效时返回 400；只支持 POST', async t => {
  const { call, conflict } = await boot(t)
  const { original, pending } = await conflict('V')
  assert.equal((await resolve(call, pending.id, { choice: 'merge', version: original.version })).status, 400)
  assert.equal((await resolve(call, pending.id, { choice: 'keep' })).status, 400)
  assert.equal((await call(`/product/memory/pending/${pending.id}/resolve`)).status, 405)
  assert.equal((await call('/product/memory/pending', 'POST', {})).status, 405)
})

test('两种选择都在一个事务里：删除待确认条目失败时原条目的改动一起回滚', async t => {
  const { home, call, items, conflict } = await boot(t)
  const { original, pending } = await conflict('T')
  database(home).exec(`CREATE TRIGGER refuse_pending_delete BEFORE DELETE ON memories WHEN old.status = 'pending'
    BEGIN SELECT RAISE(ABORT, 'refused'); END`)
  const failed = await resolve(call, pending.id, { choice: 'replace', version: original.version })
  assert.equal(failed.status, 500)
  assert.deepEqual((await items()).map(item => [item.content, item.version]), [['汇报用列表 TA', original.version]])
  assert.equal((await call('/product/memory/pending')).body.items.length, 1)
  database(home).exec('DROP TRIGGER refuse_pending_delete')
  assert.equal((await resolve(call, pending.id, { choice: 'replace', version: original.version })).status, 200)
})
