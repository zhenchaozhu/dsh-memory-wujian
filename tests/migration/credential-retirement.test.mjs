import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, win32 } from 'node:path'
import { closeStore, database } from '../../store/db.mjs'
import { createItem, getItem } from '../../store/memory.mjs'
import { listPending, resolvePending } from '../../store/pending.mjs'
import { legacyWriter } from '../support/legacy-credential-fixture.mjs'
import { createHmac } from 'node:crypto'

const marker = 'syntheticTestValue0123456789'
function account(t) {
  const home = mkdtempSync(join(tmpdir(), 'credential-round2-'))
  mkdirSync(join(home, 'memory'))
  t.after(() => { closeStore(home); rmSync(home, { recursive: true, force: true }) })
  return home
}

test('成功迁移后旧备份损坏或移走仍使用已提交的库', t => {
  const home = account(t), file = join(home, 'memory/entries.v1-backup.json')
  writeFileSync(join(home, 'memory/entries.json'), JSON.stringify({ memory: { items: [{ id: 'fact', text: '安全事实' }] } }))
  assert.equal(getItem(home, 'fact').content, '安全事实'); closeStore(home)
  writeFileSync(file, '{')
  assert.equal(getItem(home, 'fact').content, '安全事实'); closeStore(home)
  rmSync(file)
  assert.equal(getItem(home, 'fact').content, '安全事实')
})

test('首版备份可重新导入安全遗忘项及混合项，清除无效时间', t => {
  const home = account(t), restored = account(t)
  const memory = { blocked: ['安全遗忘项', `混合遗忘项\npassword=${marker}`, `password=${marker}`], items: [{ id: 'x', text: '安全', updated: marker }] }
  writeFileSync(join(home, 'memory/entries.json'), JSON.stringify({ updatedAt: marker, memory }))
  const db = database(home), backup = readFileSync(join(home, 'memory/entries.v1-backup.json'), 'utf8')
  assert.equal(db.prepare('SELECT updated_at FROM settings').get().updated_at, null)
  assert.match(db.prepare('SELECT updated_day FROM memories').get().updated_day, /^\d{4}-\d\d-\d\d$/)
  assert.equal(backup.includes(marker), false)
  writeFileSync(join(restored, 'memory/entries.json'), backup)
  for (const content of ['安全遗忘项', '混合遗忘项']) assert.throws(() => createItem(restored, { content, type: 'project' }), { status: 409 })
})

test('升级后安全候选留待用户确认或丢弃，旧 settings 时间已清除', async t => {
  const home = account(t), { old, db, close } = await legacyWriter(home)
  const parent = old.createItem(home, { type: 'project', content: `password=${marker}` }).item
  for (const content of ['保留的候选', '丢弃的候选']) old.createItem(home, { type: 'project', content }, { pendingOf: parent.id })
  db.prepare('UPDATE settings SET updated_at=?').run(marker); close()
  assert.equal(getItem(home, parent.id), undefined)
  assert.equal(database(home).prepare('SELECT updated_at FROM settings').get().updated_at, null)
  const entries = listPending(home)
  assert.equal(entries.length, 2)
  for (const { pending, original } of entries) {
    assert.equal(pending.status, 'pending'); assert.equal(original, null)
    const keepCandidate = pending.content === '保留的候选'
    resolvePending(home, pending.id, { choice: keepCandidate ? 'replace' : 'keep', version: pending.version })
    assert.equal(getItem(home, pending.id)?.status, keepCandidate ? 'active' : undefined)
  }
  assert.deepEqual(listPending(home), [])
})

test('跨平台重启可恢复 Windows 相对路径的未提交移动', t => {
  const home = account(t), db = database(home)
  const key = db.prepare("SELECT value FROM meta WHERE key='retirement_key'").get().value
  const stage = 'memory/.credential-retirement-' + createHmac('sha256', key).update('file recovery').digest('hex')
  closeStore(home)
  mkdirSync(join(home, stage))
  writeFileSync(join(home, stage, '0.old'), 'ordinary backup')
  const moves = [[win32.join('memory', 'entries.v1-backup.json'), win32.join(stage, '0.old')]]
  writeFileSync(join(home, stage, 'moves.json'), JSON.stringify({ token: 'uncommitted', moves }))
  database(home)
  assert.equal(readFileSync(join(home, 'memory/entries.v1-backup.json'), 'utf8'), 'ordinary backup')
})
