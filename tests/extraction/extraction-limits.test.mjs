// Automatic extraction (ticket 06): the 32 KB input bound, and a store from before schema 4.
import test from 'node:test'
import assert from 'node:assert/strict'
import { extractionHost, fakeSession, ops, until } from '../support/extraction-host.mjs'
import { SCHEMA_VERSION, closeStore, database } from '../../store/db.mjs'
import { listItems } from '../../store/memory.mjs'
import { extractionLog } from '../../store/extraction.mjs'

const text = call => call.messages.map(message => message.content.map(block => block.text).join('')).join('\n')
const size = call => Buffer.byteLength(call.system + text(call), 'utf8')
const wait = ms => new Promise(done => setTimeout(done, ms))

test('输入超过 32 KB 时保留全部用户消息，从最早的助手回复开始截断', async t => {
  const host = await extractionHost(t)
  const s = fakeSession(host)
  for (let i = 1; i <= 4; i++) s.turn(`第 ${i} 轮的偏好说明，日报格式保持一致 U${i}`, `A${i} ` + '助手回复正文'.repeat(700))
  await until(() => host.calls.length, '提取请求')
  const [call] = host.calls
  assert.ok(size(call) <= 32768, `${size(call)} 字节`)
  for (let i = 1; i <= 4; i++) assert.ok(text(call).includes(`U${i}`), `U${i}`)
  assert.ok(!text(call).includes('A1 ') && text(call).includes('A4 '), '先截掉最早的助手回复')
})

test('只算用户消息就超过 32 KB 时按事件顺序拆成多段，分别提取，不丢也不重复', async t => {
  const host = await extractionHost(t)
  const s = fakeSession(host)
  for (let i = 1; i <= 6; i++) s.turn(`U${i} ` + '很长的用户需求描述'.repeat(300))
  await until(() => host.calls.length >= 2, '拆成多段')
  await wait(150)
  const seen = host.calls.map(call => [1, 2, 3, 4, 5, 6].filter(i => text(call).includes(`U${i} `)))
  assert.deepEqual(seen.flat(), [1, 2, 3, 4, 5, 6])
  for (const call of host.calls) assert.ok(size(call) <= 32768, `${size(call)} 字节`)
  assert.ok(extractionLog(host.home, s.session.id).every(row => row.status === 'done'))
})

test('schema 4 之前的账号启动时补建提取进度表和待确认关联列，随后照常提取', async t => {
  const first = await extractionHost(t)
  const db = database(first.home)
  db.exec('DROP TABLE extraction_cursors; DROP TABLE extraction_log; ALTER TABLE memories DROP COLUMN pending_of')
  db.prepare("UPDATE meta SET value = '3' WHERE key = 'schema_version'").run()
  await first.dispose()
  closeStore(first.home)
  const host = await extractionHost(t, { home: first.home })
  assert.equal(database(host.home).prepare("SELECT value FROM meta WHERE key = 'schema_version'").get().value, String(SCHEMA_VERSION))
  host.reply(() => ops({ op: 'add', type: 'feedback', durability: 'permanent', projectScoped: false, content: '升级后记住 UP1', why: '长期偏好' }))
  const s = fakeSession(host)
  s.turn('以后日报都别写总结了，只列今天具体改了哪些地方就行，这个习惯一直保持下去')
  await until(() => listItems(host.home).length === 1, '升级后写入')
  assert.equal(listItems(host.home)[0].pendingOf, null)
  assert.equal(extractionLog(host.home, s.session.id).length, 1)
})
