import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createItem, updateItem, listItems, deleteItem, getItem } from '../../store/memory.mjs'
import { database, closeStore } from '../../store/db.mjs'
import { importItems, exportItems } from '../../store/transfer.mjs'

import { legacyWriter } from '../support/legacy-credential-fixture.mjs'
import { readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { searchMemories } from '../../store/search.mjs'

import { extractionHost, fakeSession, memoryTool, ops, until, visibleMemory } from '../support/extraction-host.mjs'
import { consolidationHost, inputOf } from '../support/consolidation-host.mjs'

// Inject a historical row directly so a passing wire check cannot be explained by ingress alone.
test('all synthetic receivers see clean content, including historical candidates', async t => {
  const m = marker(), auth = marker(), pem = `-----BEGIN PRIVATE KEY-----\n${m}\n${'A'.repeat(2500)}\n-----END PRIVATE KEY-----`
  const host = await consolidationHost(t, { about: `关于用户\npassword=${m}`, consolidation: { intervalMs: 60000 } })
  const db = database(host.home)
  for (const word of ['甲', '乙', '丙', '丁', '戊', '己']) {
    const id = host.add(`星图项目日报规范 ${word}`, { type: 'project' })
    db.prepare('UPDATE memories SET content = ? WHERE id = ?').run(`${fact} 星图项目日报规范 ${word}\npassword=${m}`, id)
  }
  host.reply(call => call.purpose === 'memory-consolidation' ? '{"merges":[]}' : ops({ op: 'add', type: 'reference', content: `安全抽取事实\npassword=${m}`, why: '长期有效' }))
  const session = fakeSession(host)
  const messageFact = '星图项目每次汇报都应说明各项目的更新情况和变量约定。'
  const passwordMarker = marker()
  const fields = { fact: messageFact, password: passwordMarker }
  // Put each value on its own line, as in multi-line configuration exports.
  const message = JSON.stringify(fields, null, 2).replaceAll('": ', '":\n    ')
  assert.deepEqual(JSON.parse(message), fields)
  session.turn(`${message}\nAPI_KEY=${m}`, pem)
  await until(() => listItems(host.home).some(row => row.content === '安全抽取事实'), '抽取落库')
  await host.consolidate()
  const extraction = host.calls.filter(call => call.purpose === 'memory-extraction' && call.sessionId === session.session.id).map(inputOf)
  assert.equal(extraction.length, 1, 'expected one extraction request for this turn')
  assert.ok(extraction[0].includes(messageFact), 'extraction data must retain the message fact')
  assert.equal(extraction[0].split(passwordMarker).length - 1, 0, 'JSON password marker hits')
  const consolidation = host.requests().map(inputOf)
  for (const [stage, bodies] of Object.entries({ extraction, consolidation })) {
    const count = bodies.join('\n').split(m).length - 1
    t.diagnostic(`${stage}: ${bodies.length} received, ${count} marker hits`)
    assert.ok(bodies.length, stage); assert.equal(count, 0, stage)
    assert.ok(bodies.every(body => !body.includes(auth)), stage)
    assert.ok(bodies.some(body => body.includes('星图')), stage)
  }
})

// Build the fixture with the shipped implementation, not with the migration under test.
test('v0.6.0 upgrade cleans readable SQLite, old snapshots and plugin backups before recall, and drops the FTS and vector stores', async t => {
  const home = account(t), m = marker(), secret = `password=${m}\nsk-${m}\n-----BEGIN PRIVATE KEY-----\n${m}\n-----END PRIVATE KEY-----`
  const { old, db, close } = await legacyWriter(home)
  const { item } = old.createItem(home, { content: `${fact}\n${secret}`, type: 'project' })
  for (const [key, value] of Object.entries({ vector_enabled: true, vector_base_url: 'http://127.0.0.1:9/v1', vector_model: 'old' })) {
    db.prepare('INSERT INTO local_config VALUES (?,?)').run(key, JSON.stringify(value))
  }
  const pending = old.createItem(home, { content: '待确认事实\n' + secret, type: 'reference' }, { pendingOf: item.id }).item
  const archived = old.createItem(home, { content: '已归档事实\n' + secret, type: 'project' }).item
  db.prepare("UPDATE memories SET status='archived' WHERE id=?").run(archived.id)
  db.prepare('INSERT INTO blocked VALUES (0, ?)').run(`forgotten ${secret}`)
  db.prepare("INSERT INTO archive(memory_id, reason,batch_id,archived_at,snapshot) VALUES(?,'exact',1,'now',?)").run(archived.id, JSON.stringify(archived))
  db.prepare("INSERT INTO memory_vectors VALUES(?,'old',1,zeroblob(4),'now')").run(item.id)
  db.prepare('INSERT INTO memory_search VALUES (?, ?)').run('stale', m)
  // memory_search is the full-text index 0.6.0 kept; the upgrade drops it (ADR-0007), so after it the table is gone.
  const tableCounts = connection => Object.fromEntries(['memories', 'archive', 'blocked', 'memory_search']
    .filter(table => connection.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(table))
    .map(table => [table, JSON.stringify(connection.prepare('SELECT * FROM ' + table).all()).split(m).length - 1]))
  const sqlBefore = tableCounts(db)
  assert.ok(Object.values(sqlBefore).every(n => n > 0))
  close()
  writeFileSync(join(home, 'memory/entries.v1-backup.json'), JSON.stringify({ memory: { blocked: [`forgotten ${secret}`], items: [{ text: item.content }] } }))
  // Every file below memory/, the domain files and the pre-migration backup included (ticket 04).
  const fileHits = () => readdirSync(join(home, 'memory'), { recursive: true, withFileTypes: true }).filter(entry => entry.isFile())
    .reduce((n, entry) => n + readFileSync(join(entry.parentPath, entry.name)).toString('latin1').split(m).length - 1, 0)
  const before = fileHits()
  assert.ok(before > 0)
  const host = await extractionHost(t, { home })
  assert.equal(database(home).prepare("SELECT 1 FROM sqlite_master WHERE name = 'memory_vectors'").get(), undefined, '向量表已删除（ADR-0005）')
  assert.equal(database(home).prepare("SELECT 1 FROM local_config WHERE key LIKE 'vector%'").get(), undefined, '向量设置已删除')
  const sqlAfter = tableCounts(database(home))
  assert.ok(Object.values(sqlAfter).every(n => n === 0))
  assert.equal('memory_search' in sqlAfter, false, '全文索引已删除（ADR-0007）')
  assert.equal(database(home).prepare('SELECT content FROM memories WHERE id=?').get(pending.id).content, '待确认事实')
  assert.equal(JSON.parse(database(home).prepare('SELECT snapshot FROM archive').get().snapshot).content, '已归档事实')
  const hits = searchMemories(home, { query: '星图项目' })
  assert.equal(hits.some(row => row.content === fact), true)
  assert.equal(JSON.stringify(exportItems(home)).includes(m), false)
  assert.equal(fileHits(), 0)
  assert.throws(() => createItem(home, { content: 'forgotten', type: 'project' }), { status: 409 })
  deleteItem(home, item.id, hits[0].version, { block: true })
  assert.equal(database(home).prepare('SELECT count(*) AS n FROM blocked WHERE instr(text, ?)').get(fact).n, 0)
  assert.throws(() => createItem(home, { content: fact, type: 'project' }), { status: 409 })
  t.diagnostic(`SQLite markers ${JSON.stringify(sqlBefore)} -> ${JSON.stringify(sqlAfter)}`)
  await host.dispose()
  t.diagnostic(`legacy files marker occurrences: ${before} -> ${fileHits()}; recalled project facts: ${hits.length}`)
})

const account = t => {
  const home = mkdtempSync(join(tmpdir(), 'guard-'))
  t.after(() => { closeStore(home); rmSync(home, { recursive: true, force: true }) })
  return home
}
const marker = () => randomUUID().replaceAll('-', '')
const fact = '星图项目从 ${PROJECT_API_KEY} 读取凭据'
test('普通字段中的凭据不产生空赋值，中文变量说明保留原文', t => {
  const home = account(t)
  for (const content of ['API_KEY 是从环境变量读取的', '密码从 DB_PASSWORD 读取，变量名为 DB_PASSWORD']) {
    assert.equal(createItem(home, { content, type: 'project' }).item.content, content)
  }
  for (const content of ['API_KEY=$env:PROJECT_API_KEY', 'password=${Env:DB_PASSWORD}']) {
    assert.equal(createItem(home, { content, type: 'project' }).item.content, content)
  }
  const fenced = ['```powershell', `password=${marker()}`, '```'].join('\n')
  assert.throws(() => createItem(home, { content: fenced, type: 'project' }))
  assert.equal(createItem(home, { content: fact + '\n' + fenced, type: 'project' }).item.content, fact)
  assert.throws(() => createItem(home, { content: `endpoint="sk-${marker()}"`, type: 'project' }))
})

// Formatted (pretty-printed) JSON is still legal JSON: RFC 8259 allows any run of space, tab, CR
// or newline around ':'. A password field must be caught the same way whether it is compact or
// wrapped onto its own lines; a safe reference on its own line must still be kept.
test('格式化 JSON 中跨行的密码字段按合法 JSON 空白语义清洗，纯凭据整条拒绝，混合内容保留安全事实', t => {
  const home = account(t)
  const layouts = {
    compact: m => `${fact}\n{"password":"${m}","host":"db.local"}`,
    spaced: m => `${fact}\n{"password" : "${m}", "host": "db.local"}`,
    newline: m => `${fact}\n{\n  "password":\n    "${m}",\n  "host": "db.local"\n}`,
    crlf: m => `${fact}\r\n{\r\n  "password":\r\n    "${m}"\r\n}`,
  }
  for (const [name, build] of Object.entries(layouts)) {
    const m = marker(), content = build(m)
    const { item } = createItem(home, { content, type: 'project' }, { origin: 'conversation' })
    assert.equal(item.content.includes(m), false, name)
    assert.ok(item.content.startsWith(fact), name)
  }
  // A pure credential field, however the whitespace is laid out, leaves nothing to save.
  for (const pure of [`{"password":"${marker()}"}`, `{\n  "password":\n    "${marker()}"\n}`]) {
    assert.throws(() => createItem(home, { content: pure, type: 'project' }), pure)
  }
  // A safe environment-variable reference on its own line is not a literal and must survive.
  const reference = `${fact}\n{\n  "password":\n    "\${DB_PASSWORD}"\n}`
  assert.ok(createItem(home, { content: reference, type: 'project' }).item.content.includes('DB_PASSWORD'))
})

import { DatabaseSync } from 'node:sqlite'
import { existsSync, mkdirSync } from 'node:fs'
import { openStore } from '../../store/db.mjs'
import { policyKey } from '../../store/legacy.mjs'
import { readPolicy, writePolicy } from '../../store/policy.mjs'

test('旧库读者占用 WAL 时不开放记忆但不谎称迁移失败，释放后重试完成清理', async t => {
  const home = account(t), writer = await legacyWriter(home)
  const { item } = writer.old.createItem(home, { type: 'project', content: fact })
  writer.close()
  const reader = new DatabaseSync(join(home, 'memory/memory.db'))
  try {
    reader.exec('BEGIN; SELECT count(*) FROM memories')
    // The logical import already committed (first-version files already retired); only the
    // trailing WAL checkpoint is blocked. This must not be reported as a rolled-back migration.
    const pending = openStore(home, { logger: { warn() {} } })
    assert.equal(pending.state, 'pending_cleanup')
    assert.doesNotMatch(pending.error, /迁移失败/)
    assert.throws(() => listItems(home), { status: 503 })
  } finally { reader.close() }
  assert.equal(openStore(home, { retry: true }).state, 'done')
  assert.deepEqual(listItems(home).map(row => [row.id, row.content]), [[item.id, fact]])
})

test('备份无效时首版原件和关闭策略保留，重试导入一致的私有范围', t => {
  const home = account(t), path = name => join(home, 'memory', name)
  mkdirSync(path('session-policies'), { recursive: true })
  const workspace = `dir/sk-${marker()}`, id = `sk-${marker()}`
  const doc = JSON.stringify({ memory: { items: [{ id, text: fact, workspace }] } })
  const policy = JSON.stringify({ enabled: false, workspace, fromSeq: 3, timeZone: 'Asia/Shanghai' })
  const policyFile = `session-policies/${policyKey('old')}.json`
  writeFileSync(path('entries.json'), doc); writeFileSync(path(policyFile), policy)
  writeFileSync(path('entries.v1-backup.json'), Buffer.from([0xff]))
  assert.equal(openStore(home, { logger: { warn() {} } }).state, 'failed')
  assert.equal(readFileSync(path('entries.json'), 'utf8'), doc)
  assert.equal(readFileSync(path(policyFile), 'utf8'), policy)
  assert.equal(readPolicy(home, 'old').enabled, false)
  writeFileSync(path('entries.v1-backup.json'), '{}')
  // Fail after every rename but before SQLite commit, then retry on a new connection.
  const control = new DatabaseSync(path('memory.db'))
  try {
    control.exec("CREATE TRIGGER stop_import BEFORE INSERT ON meta WHEN new.key='schema_version' BEGIN SELECT raise(ABORT,'test fault'); END")
    assert.equal(openStore(home, { retry: true, logger: { warn() {} } }).state, 'failed')
    assert.equal(readFileSync(path('entries.json'), 'utf8'), doc)
    assert.equal(readFileSync(path(policyFile), 'utf8'), policy)
    assert.equal(readPolicy(home, 'old').enabled, false)
    assert.equal(control.prepare("SELECT count(*) AS n FROM meta WHERE key IN ('migrated','blocked_hmac_key','credential_files_retired')").get().n, 0)
    assert.equal(control.prepare('SELECT count(*) AS n FROM memories').get().n, 0)
    control.exec('DROP TRIGGER stop_import')
  } finally { control.close() }
  assert.equal(openStore(home, { retry: true }).state, 'done')
  const [item] = searchMemories(home, { query: '星图', workspace })
  assert.ok(item.workspace && item.workspace !== workspace); assert.notEqual(item.id, id)
  const backup = JSON.parse(readFileSync(path('entries.v1-backup.2.json'))).memory.items[0]
  assert.deepEqual([backup.id, backup.workspace], [item.id, item.workspace])
  assert.deepEqual(readPolicy(home, 'old'), { ...JSON.parse(policy), workspace: item.workspace })
  assert.deepEqual(JSON.parse(readFileSync(path(policyFile.replace('session-policies/', 'session-policies.v1-backup/')))), readPolicy(home, 'old'))
  writePolicy(home, 'new', true, workspace); closeStore(home)
  assert.equal(readPolicy(home, 'new').workspace, item.workspace)
  assert.equal(searchMemories(home, { query: '星图', workspace: 'another' }).length, 0)
  assert.equal(existsSync(path('entries.json')), false)
})

test('首版来源经导入与备份仍可按原会话遗忘，非法策略时区不落库', async t => {
  const home = account(t), dir = join(home, 'memory'), original = `sk-${marker()}`
  mkdirSync(join(dir, 'session-policies'), { recursive: true })
  writeFileSync(join(dir, 'entries.json'), JSON.stringify({ memory: { items: [{ id: 'v1', text: fact, sourceId: original }] } }))
  const filename = `${policyKey('zone-test')}.json`
  writeFileSync(join(dir, 'session-policies', filename), JSON.stringify({ enabled: false, timeZone: 'Unknown/Example' }))
  const db = database(home), item = getItem(home, 'v1')
  assert.ok(item.source && item.source !== original)
  const backup = JSON.parse(readFileSync(join(dir, 'entries.v1-backup.json')))
  assert.equal(backup.memory.items[0].sourceId === item.source, true)
  assert.equal(db.prepare('SELECT time_zone FROM session_policies WHERE key=?').get(policyKey('zone-test')).time_zone, null)
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'session-policies.v1-backup', filename))), { enabled: false })
  const { forgetSession } = await import('../../store/forget.mjs')
  assert.equal(forgetSession(home, original, { sourceMemories: true }).memories, 1)
  assert.equal(getItem(home, 'v1'), undefined)
})

test('历史 ID 重映射保留待确认、归档目标和快照引用', async t => {
  const home = account(t), { old, db, close } = await legacyWriter(home)
  const sensitive = `sk-${marker()}`, archivedId = `sk-${marker()}`
  const target = old.createItem(home, { content: '保留的事实', type: 'project' }).item
  const archived = old.createItem(home, { content: '历史事实', type: 'project' }).item
  db.prepare('UPDATE memories SET id=? WHERE id=?').run(sensitive, target.id)
  db.prepare("UPDATE memories SET status='archived',id=? WHERE id=?").run(archivedId, archived.id)
  const pending = old.createItem(home, { content: '待确认版本', type: 'project' }, { pendingOf: sensitive }).item
  db.prepare("INSERT INTO archive(memory_id,target_id,reason,batch_id,archived_at,snapshot) VALUES(?,?,'exact',1,'2026-01-01T00:00:00Z',?)")
    .run(archivedId, sensitive, JSON.stringify({ ...archived, id: archivedId }))
  close()
  const upgraded = database(home), [hit] = searchMemories(home, { query: '保留' })
  const entry = upgraded.prepare('SELECT * FROM archive').get()
  assert.notEqual(hit.id, sensitive); assert.notEqual(entry.memory_id, archivedId)
  assert.equal(entry.target_id, hit.id)
  assert.equal(JSON.parse(entry.snapshot).id, entry.memory_id)
  const { call } = await extractionHost(t, { home })
  const [archive] = (await call('/product/memory/archived')).data.items
  assert.equal(archive.targetId, hit.id)
  const restored = await call(`/product/memory/archived/${encodeURIComponent(archive.id)}/restore`, 'POST')
  assert.equal(restored.status, 200); assert.equal(restored.data.item.content, '历史事实')
  const [candidate] = (await call('/product/memory/pending')).data.items
  assert.equal(candidate.original.id, hit.id)
  const chosen = await call(`/product/memory/pending/${pending.id}/resolve`, 'POST', { choice: 'replace', version: candidate.original.version })
  assert.equal(chosen.data.item.content, '待确认版本')
  assert.equal(upgraded.prepare("SELECT 1 FROM sqlite_master WHERE name = 'memory_search'").get(), undefined, '全文索引已删除，不再留有旧 ID')
})

// A credential-shaped historical source must keep its association with the item (a stable key,
// never emptied by text redaction) while an ordinary session id used at runtime keeps matching
// forgetSession exactly, before and after the same migration that cleans the historical one.
test('历史来源标识含凭据时改用稳定键而非清空；忘记会话仍按原会话标识精确匹配', async t => {
  const home = account(t), { old, db, close } = await legacyWriter(home)
  db.prepare('INSERT INTO session_policies(key,enabled,time_zone) VALUES(?,0,?)').run(policyKey('old-zone'), 'Unknown/Example')
  const sensitiveSource = `sk-${marker()}`
  const historical = old.createItem(home, { content: '历史来源事实', type: 'project' }, { origin: 'conversation', source: sensitiveSource }).item
  const archived = old.createItem(home, { content: '历史归档事实', type: 'project' }, { origin: 'conversation', source: sensitiveSource }).item
  db.prepare("UPDATE memories SET status='archived' WHERE id=?").run(archived.id)
  db.prepare("INSERT INTO archive(memory_id,reason,batch_id,archived_at,snapshot) VALUES(?,'exact',1,'2026-01-01T00:00:00Z',?)")
    .run(archived.id, JSON.stringify({ ...archived, source: sensitiveSource }))
  const live = old.createItem(home, { content: '活跃会话事实', type: 'project' }, { origin: 'conversation', source: 'kept-session' }).item
  close()

  const upgraded = database(home)
  assert.equal(upgraded.prepare('SELECT time_zone FROM session_policies WHERE key=?').get(policyKey('old-zone')).time_zone, null)
  const migratedRow = upgraded.prepare('SELECT source FROM memories WHERE id=?').get(historical.id)
  // Not emptied, not left as the literal credential, and not merely redacted whitespace.
  assert.notEqual(migratedRow.source, null)
  assert.ok(migratedRow.source && migratedRow.source !== sensitiveSource)
  assert.equal(migratedRow.source.includes(sensitiveSource.slice(3)), false)
  const archiveSnapshot = JSON.parse(upgraded.prepare('SELECT snapshot FROM archive').get().snapshot)
  assert.equal(archiveSnapshot.source === migratedRow.source, true)
  // An ordinary runtime session id is untouched by the same pass.
  assert.equal(upgraded.prepare('SELECT source FROM memories WHERE id=?').get(live.id).source, 'kept-session')

  const pending = createItem(home, { content: '待确认项目事实', type: 'project' },
    { origin: 'auto', source: sensitiveSource, pendingOf: historical.id }).item
  assert.equal(pending.status, 'pending')
  const { forgetSession } = await import('../../store/forget.mjs')
  closeStore(home)
  assert.deepEqual(forgetSession(home, sensitiveSource, { sourceMemories: true }), { policies: 0, memories: 3 })
  const reopened = database(home)
  assert.equal(reopened.prepare('SELECT count(*) AS n FROM memories WHERE id IN (?,?,?)').get(historical.id, archived.id, pending.id).n, 0)
  assert.equal(reopened.prepare('SELECT count(*) AS n FROM archive WHERE memory_id=?').get(archived.id).n, 0)
  assert.equal(pending.source === migratedRow.source, true)
  assert.equal(getItem(home, live.id).source, 'kept-session')
  assert.deepEqual(forgetSession(home, 'kept-session', { sourceMemories: true }), { policies: 0, memories: 1 })
  assert.equal(getItem(home, live.id), undefined)
})

const samples = () => {
  const m = marker()
  return [`sk-${m}`, `PROJECT_API_KEY=${m}`, `{"password": "${m}"}`, `-----BEGIN PRIVATE KEY-----\n${m}\n-----END PRIVATE KEY-----`]
}
test('conversation save distinguishes literal assignments from safe environment lookups', async t => {
  const host = await extractionHost(t), m = marker()
  const save = content => memoryTool(host, { action: 'save', type: 'project', content }, { id: 'source' })
  for (const content of [`记住：const API_KEY = '${m}';`, `sk_test_${m}`, `glpat-${m}`, `密码是：${m}`, `PRIVATE_KEY=-----BEGIN OPENSSH PRIVATE KEY-----\n${m}\n-----END OPENSSH PRIVATE KEY-----`, `-----BEGIN PGP PRIVATE KEY BLOCK-----\n${m}\n-----END PGP PRIVATE KEY BLOCK-----`]) {
    await assert.rejects(save(content))
  }
  const wrapped = `请帮我记住：{"password":"${m}"}`
  await assert.rejects(save(wrapped))
  assert.equal(database(host.home).prepare('SELECT count(*) AS n FROM memories').get().n, 0)
  const mixed = (await save(`${wrapped}\n${fact}`)).item.content
  assert.equal(mixed.includes(fact) && !mixed.includes(m), true)
  const plain = '模板使用空对象 {}'
  assert.equal((await save(plain)).item.content, plain)
  for (const ref of ["process.env['PROJECT_API_KEY']", 'os.getenv("PROJECT_API_KEY")', '$PROJECT_API_KEY']) {
    const content = `API_KEY=${ref}`
    assert.equal((await save(content)).item.content, content)
  }
  await save(`${fact}\nAPI_KEY=${m}`)
  const recalled = { context: await visibleMemory(host, { id: 'different-session' }) }
  assert.ok(recalled.context.includes(fact)); assert.ok(!recalled.context.includes(m))
})

test('credential-only writes are rejected; imports and edits keep only the project fact', t => {
  const home = account(t)
  const privateScope = `sk-${marker()}`
  assert.throws(() => createItem(home, { content: fact, type: 'project', workspace: privateScope }))
  assert.equal(importItems(home, [{ content: fact, type: 'project', workspace: privateScope }]).imported, 0)
  for (const secret of samples()) {
    assert.throws(() => createItem(home, { content: secret, type: 'project' }))
    const { item } = createItem(home, { content: `${fact}\n${secret}`, type: 'project' }, { origin: 'conversation' })
    assert.equal(item.content === fact, true)
    const updated = updateItem(home, item.id, { content: `changed ${fact}\n${secret}`, version: item.version })
    assert.equal(updated.content === `changed ${fact}`, true)
    deleteItem(home, updated.id, updated.version)
    const imported = importItems(home, [{ content: secret, type: 'project' }, { content: `${fact}\n${secret}`, type: 'project' }])
    assert.equal(imported.imported, 1)
    const [saved] = listItems(home)
    assert.equal(saved.content === fact, true)
    deleteItem(home, saved.id, saved.version)
  }
  for (const content of ['PROJECT_API_KEY', 'API_KEY=${PROJECT_API_KEY}', 'password: process.env.DB_PASSWORD']) {
    assert.equal(createItem(home, { content, type: 'reference' }).item.content, content)
  }
})
