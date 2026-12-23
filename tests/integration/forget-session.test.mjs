// forgetSession: what the carrier calls, with no Host running, when a session is deleted for good
// (PD-W04: its memory switch; PD-W06: the long-term items it is the source of; PD-W07: idempotent, 503).
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as plugin from '../../index.mjs'
import { extractionHost, fakeSession, ops, until, visibleMemory } from '../support/extraction-host.mjs'
import { closeStore, database } from '../../store/db.mjs'

const MARK = 'zebrafox'
const PREF = '以后日报都别写总结了，只列今天具体改了哪些地方就行，这个习惯一直保持下去'
const add = (content, type = 'feedback') => ({ op: 'add', type, durability: 'permanent', projectScoped: false, content, why: '长期偏好' })
const exec = (id, cwd = '/w1') => ({ callId: 'c', name: 'memory', agent: { session: { id, header: { cwd } } }, signal: new AbortController().signal })
const forget = (...args) => {
  assert.equal(typeof plugin.forgetSession, 'function', 'index.mjs 未导出 forgetSession')
  return plugin.forgetSession(...args)
}

// Everything of memory a session can get (ADR-0006): its system prompt section and every file it can read.
const brought = (host, _text, id = 'reader') => visibleMemory(host, { id, cwd: '/w1' })

const items = async host => (await host.call('/product/memory/items')).data.items
const contents = async host => (await items(host)).map(item => item.content).sort()

/**
 * Session `gone` is the source of an active item (extraction), a disabled one (memory tool, then
 * switched off), a pinned one (saved, then edited on the page) and a pending one that would replace a
 * manual item; session `kept` saved one item and proposed a pending replacement of `gone`'s pinned
 * item. Two manual items have no source. Both sessions have a stored switch.
 */
async function seeded(t) {
  const host = await extractionHost(t)
  const { home, call } = host
  plugin.writePolicy(home, 'gone', true, '/w1')
  plugin.writePolicy(home, 'kept', false, '/w2')
  const manual = (await call('/product/memory/items', 'POST', { content: '汇报一律用文字段落 P1', type: 'feedback' })).data.item
  await call('/product/memory/items', 'POST', { content: `${MARK} 手动添加的条目`, type: 'feedback' })
  const save = (id, content) => host.tools.get('memory').execute({ action: 'save', type: 'feedback', content }, exec(id))
  const disabled = (await save('gone', `${MARK} 已停用的会话条目`)).item
  await call('/product/memory/items/' + disabled.id, 'PATCH', { version: 1, status: 'disabled' })
  plugin.writePolicy(home, 'kept', true, '/w2')
  await save('kept', `${MARK} 其他会话的条目`)
  plugin.writePolicy(home, 'kept', false, '/w2')
  // Edited on the page, it is pinned and keeps its source; `kept` later proposes to replace it.
  const edited = (await save('gone', '周报一律用列表 W1')).item
  await call('/product/memory/items/' + edited.id, 'PATCH', { version: 1, content: '周报一律用列表 W2' })
  const pending = async count => until(async () => (await call('/product/memory/pending')).data.items.length === count, '提取写入待确认条目')
  host.reply(() => ops(add('汇报一律用表格 PC'), add(`${MARK} 自动记住的会话条目`, 'project')))
  fakeSession(host, { id: 'gone' }).turn(PREF)
  await pending(1)
  await until(async () => (await contents(host)).includes(`${MARK} 自动记住的会话条目`), '提取写入条目')
  plugin.writePolicy(home, 'kept', true, '/w2')
  host.reply(() => ops(add('周报一律用段落 W3')))
  fakeSession(host, { id: 'kept' }).turn(PREF)
  await pending(2)
  plugin.writePolicy(home, 'kept', false, '/w2')
  const replacing = (await call('/product/memory/pending')).data.items.find(entry => entry.original.id === edited.id)
  assert.equal(replacing?.pending.source, 'kept')
  return { host, manual, stale: (await items(host)).find(item => item.source === 'gone') }
}

test('删除会话后其开关与来源为该会话的记忆（含已停用、待确认）都不在，其他会话与手动条目保留', async t => {
  const { host, manual, stale } = await seeded(t)
  assert.match(await brought(host, `${MARK} 会话条目`), /自动记住的会话条目/)
  await host.dispose()
  assert.deepEqual(forget(host.home, 'gone', { sourceMemories: true }), { policies: 1, memories: 5 })
  const after = await extractionHost(t, { home: host.home })
  assert.deepEqual(await contents(after), [`${MARK} 其他会话的条目`, `${MARK} 手动添加的条目`, '汇报一律用文字段落 P1'])
  assert.deepEqual((await after.call('/product/memory/pending')).data.items, [])
  assert.doesNotMatch(await brought(after, `${MARK} 会话条目`), /自动记住的会话条目|已停用的会话条目/)
  assert.equal(plugin.storedPolicy(after.home, 'gone'), undefined)
  assert.deepEqual(plugin.storedPolicy(after.home, 'kept'), { enabled: false, workspace: '/w2' })
  // A page opened before the deletion writes against the versions it showed.
  assert.equal((await after.call('/product/memory/items/' + stale.id, 'PATCH', { version: stale.version, content: '旧窗口的修改' })).status, 404)
  assert.equal((await after.call('/product/memory/items/' + manual.id, 'PATCH', { version: manual.version + 1, content: '旧版本' })).status, 409)
  assert.deepEqual(forget(after.home, 'gone', { sourceMemories: true }), { policies: 0, memories: 0 })
})

test('不删来源记忆时只删开关，条目保留；删了记忆 revision 才加 1', async t => {
  const { host } = await seeded(t)
  await host.dispose()
  const revision = () => {
    try { return database(host.home).prepare('SELECT revision FROM settings').get().revision } finally { closeStore(host.home) }
  }
  const before = revision()
  assert.deepEqual(forget(host.home, 'gone'), { policies: 1, memories: 0 })
  assert.equal(revision(), before)
  assert.deepEqual(forget(host.home, 'gone', { sourceMemories: true }), { policies: 0, memories: 5 })
  assert.equal(revision(), before + 1)
  const after = await extractionHost(t, { home: host.home })
  assert.equal((await contents(after)).length, 3)
})

test('首版数据导入失败时返回 503，什么都不写', async t => {
  const home = mkdtempSync(join(tmpdir(), 'forget-broken-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const policy = join(home, 'memory/session-policies', createHash('sha256').update('gone').digest('hex') + '.json')
  mkdirSync(join(home, 'memory/session-policies'), { recursive: true })
  writeFileSync(policy, JSON.stringify({ enabled: false }))
  writeFileSync(join(home, 'memory/entries.json'), '{ 损坏')
  assert.throws(() => forget(home, 'gone', { sourceMemories: true }), error => error.status === 503)
  assert.equal(readFileSync(join(home, 'memory/entries.json'), 'utf8'), '{ 损坏')
  assert.deepEqual(plugin.readPolicy(home, 'gone'), { enabled: false })
  // Repaired, the import brings the switch in, and the next call deletes it.
  writeFileSync(join(home, 'memory/entries.json'), JSON.stringify({ memory: { items: [{ id: 'm1', text: '首版条目', sourceId: 'gone' }] } }))
  assert.deepEqual(forget(home, 'gone', { sourceMemories: true }), { policies: 1, memories: 1 })
})
