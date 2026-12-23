// ADR-0007, tickets 04 and 05: items are written to domain files beside the store. Each scope's active
// items are in memory/<scope dir>/_inbox.md and follow every write; the store is backed
// up once before the first write of the files; a file that cannot be written fails the write.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { forgetSession } from '../../index.mjs'
import { database } from '../../store/db.mjs'
import { createItem, listItems } from '../../store/memory.mjs'
import { extractionHost, memoryTool } from '../support/extraction-host.mjs'
import { candidateIds, consolidationHost, merges } from '../support/consolidation-host.mjs'

const dirOf = workspace => workspace === null ? 'account' : join('workspaces', createHash('sha256').update(workspace).digest('hex').slice(0, 16))

/**
 * Every item the domain files hold: `{ id, type, version, status, meta, content, scope }`, scope
 * being the file's directory. Read independently of the store: a `## ` line is a topic, `### ` an
 * entry followed by its metadata comment, and the blank line before each heading is layout.
 */
function filed(home) {
  const base = join(home, 'memory'), out = []
  const dirs = [join(base, 'account'), ...(existsSync(join(base, 'workspaces')) ? readdirSync(join(base, 'workspaces')).map(name => join(base, 'workspaces', name)) : [])]
  const files = dirs.filter(existsSync).flatMap(dir => readdirSync(dir).filter(name => name.endsWith('.md')).map(name => join(dir, name)))
  for (const file of files) {
    const text = readFileSync(file, 'utf8'), scope = file.slice(base.length + 1, file.lastIndexOf('/'))
    if (file.endsWith('_inbox.md')) assert.match(text, /^---\ndomain: 新记忆\nkeywords: 待整理\ntopics: 新记忆\n---\n\n## 新记忆\n/, file)
    else assert.match(text, /^---\ndomain: .+\nkeywords: .*\ntopics: .+\n---\n\n## /, file)
    const lines = text.replace(/^---\n[\s\S]*?\n---\n/, '').split('\n')
    let entry = null
    const close = () => { if (!entry) return; if (entry.body.at(-1) === '') entry.body.pop(); const { body, ...rest } = entry; out.push({ ...rest, content: body.join('\n').replace(/^(\\*)\\#/gm, '$1#') }); entry = null }
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].startsWith('## ')) { close(); continue }
      if (lines[i].startsWith('### ')) {
        close()
        const [, id, type, version, status] = lines[i].match(/^### (\S+) · (\S+) · v(\d+) · (\S+)$/)
        entry = { id, type, version: Number(version), status, meta: JSON.parse(lines[++i].match(/^<!-- (.*) -->$/)[1]), scope, body: [] }
        continue
      }
      if (entry) entry.body.push(lines[i])
    }
    close()
  }
  return out
}

/** What the files must hold: the active items, expired ones included (ticket 05), page order within each scope. */
const expected = home => listItems(home).filter(item => item.status === 'active')
  .map(item => ({ id: item.id, type: database(home).prepare('SELECT type FROM memories WHERE id = ?').get(item.id).type,
    version: item.version, status: item.status, scope: dirOf(item.workspace), content: item.content }))
const inLine = (home, label) => assert.deepEqual(filed(home).map(({ meta, ...rest }) => rest).sort((a, b) => a.scope.localeCompare(b.scope)),
  expected(home).sort((a, b) => a.scope.localeCompare(b.scope)), label)

test('升级时先备份数据库（只留最新一份），再把每个范围的启用条目（含已过期、待整理归档的）写进 _inbox.md；停用、待确认、已归档的不写', async t => {
  const home = mkdtempSync(join(tmpdir(), 'domain-files-'))
  let host = await extractionHost(t, { home })
  const add = fields => host.call('/product/memory/items', 'POST', { type: 'reference', ...fields })
  const account = (await add({ content: '日报只列变化 D1' })).data.item
  const project = (await add({ content: 'A 项目发版前先灰度 D2', type: 'project', workspace: '/w/proj-a' })).data.item
  const disabled = (await add({ content: '停用的约定 D3' })).data.item
  await host.call(`/product/memory/items/${disabled.id}`, 'PATCH', { status: 'disabled', version: disabled.version })
  createItem(home, { content: '待确认的改写 D4', type: 'reference' }, { origin: 'auto', pendingOf: account.id })
  createItem(home, { content: '已过期的临时约定 D5', type: 'reference', durability: 'temporary', expiresAt: '2020-01-01T00:00:00.000Z' }, { origin: 'auto' })
  await host.dispose()
  // The store as 0.9.0 left it: no domain files yet, no backup marker, an older backup lying around.
  const db = new DatabaseSync(join(home, 'memory', 'memory.db'))
  db.prepare("DELETE FROM meta WHERE key = 'domain_files_since'").run()
  db.prepare("UPDATE meta SET value = '9' WHERE key = 'schema_version'").run()
  db.close()
  writeFileSync(join(home, 'memory', 'memory.db.bak-7'), 'old backup')

  host = await extractionHost(t, { home })
  const backups = readdirSync(join(home, 'memory')).filter(name => name.startsWith('memory.db.bak-'))
  assert.deepEqual(backups, ['memory.db.bak-9'], '只保留本次升级前的备份')
  const copy = new DatabaseSync(join(home, 'memory', 'memory.db.bak-9'), { readOnly: true })
  assert.equal(copy.prepare('SELECT COUNT(*) AS n FROM memories').get().n, 5, '备份是完整的数据库')
  copy.close()
  const items = filed(home)
  assert.deepEqual(items.map(item => [item.scope, item.content]).sort(),
    [['account', '已过期的临时约定 D5'], ['account', '日报只列变化 D1'], [dirOf('/w/proj-a'), 'A 项目发版前先灰度 D2']])
  const a = items.find(item => item.id === account.id)
  assert.deepEqual([a.type, a.version, a.status], ['reference', account.version, 'active'])
  assert.deepEqual(Object.keys(a.meta), ['workspace', 'expires_at', 'is_core', 'legacy_type', 'origin', 'source', 'created', 'updated'])
  assert.equal(items.find(item => item.id === project.id).meta.workspace, '/w/proj-a')
  assert.ok(!readdirSync(join(home, 'memory', 'workspaces')).some(name => name.includes('proj-a')), '目录名不含工作区路径')
  await host.dispose()
  host = await extractionHost(t, { home })
  assert.deepEqual(readdirSync(join(home, 'memory')).filter(name => name.startsWith('memory.db.bak-')), ['memory.db.bak-9'], '再次启动不再备份')
  inLine(home, '再次启动后文件不变')
})

test('每种写入之后，文件里的条目与表里的启用条目逐条一致', async t => {
  const host = await consolidationHost(t)
  const { call } = host
  const tool = args => memoryTool(host, args, { id: 'session-dw', cwd: '/w/proj-b' })
  const saved = (await call('/product/memory/items', 'POST', { content: '周报每周五发 W1', type: 'reference' })).data.item
  inLine(host.home, '设置页新增')
  const edited = (await call(`/product/memory/items/${saved.id}`, 'PATCH', { content: '周报每周五下午发 W1', version: saved.version })).data.item
  inLine(host.home, '设置页编辑')
  const moved = (await call(`/product/memory/items/${saved.id}`, 'PATCH', { workspace: '/w/proj-b', version: edited.version })).data.item
  inLine(host.home, '换工作区：两边的文件都改写')
  await call(`/product/memory/items/${saved.id}`, 'PATCH', { status: 'disabled', version: moved.version })
  inLine(host.home, '停用')
  const remembered = await tool({ action: 'save', type: 'project', content: 'B 项目全量发布 W2' })
  inLine(host.home, '记忆工具保存')
  await tool({ action: 'update', id: remembered.item.id, content: 'B 项目全量发布，无需灰度 W2' })
  inLine(host.home, '记忆工具更新')
  assert.equal((await call('/product/memory/import', 'POST', { items: [{ content: '导入的约定 W3', type: 'reference' }] })).status, 200)
  inLine(host.home, '导入')
  const pinned = (await call('/product/memory/items', 'POST', { content: '用户确认的原记忆 W4', type: 'reference' })).data.item
  const pending = createItem(host.home, { content: '待确认的新版本 W4', type: 'reference' }, { origin: 'auto', pendingOf: pinned.id }).item
  inLine(host.home, '待确认不进文件')
  await call(`/product/memory/pending/${pending.id}/resolve`, 'POST', { choice: 'replace', version: pinned.version })
  inLine(host.home, '处理待确认')
  host.add('重复的约定 W5'); host.add('重复的约定W5')
  await host.consolidate()
  inLine(host.home, '整理归档重复项')
  const [archived] = (await call('/product/memory/archived')).data.items
  await call(`/product/memory/archived/${archived.id}/restore`, 'POST')
  inLine(host.home, '恢复归档')
  await tool({ action: 'forget', id: remembered.item.id })
  inLine(host.home, '记忆工具忘记')
  createItem(host.home, { content: '会话里的约定 W6', type: 'reference' }, { origin: 'auto', source: 'session-gone' })
  inLine(host.home, '自动提取写入')
  forgetSession(host.home, 'session-gone', { sourceMemories: true })
  inLine(host.home, '忘记会话')
  await call(`/product/memory/items/${pinned.id}?version=${listItems(host.home).find(item => item.id === pinned.id).version}`, 'DELETE')
  inLine(host.home, '设置页删除')
})

test('正文里以 # 开头的行写成 \\#，不会被读成标题或新条目', async t => {
  const host = await extractionHost(t)
  const content = '第一行\n# 像标题的行\n### 不是新条目\n\\# 已有反斜杠'
  assert.equal((await host.call('/product/memory/items', 'POST', { content, type: 'reference' })).status, 201)
  const text = readFileSync(join(host.home, 'memory', 'account', '_inbox.md'), 'utf8')
  assert.ok(text.includes('\n\\# 像标题的行\n\\### 不是新条目\n\\\\# 已有反斜杠\n'), text)
  assert.deepEqual(filed(host.home).map(item => item.content), [content])
})

test('文件写不进去时这次写入整体失败并报错，表与文件保持一致', { skip: process.getuid?.() === 0 && 'root 不受目录权限限制' }, async t => {
  const host = await extractionHost(t)
  assert.equal((await host.call('/product/memory/items', 'POST', { content: '先写入的约定 F1', type: 'reference' })).status, 201)
  const before = readFileSync(join(host.home, 'memory', 'account', '_inbox.md'), 'utf8')
  const dir = join(host.home, 'memory', 'account')
  chmodSync(dir, 0o500)
  t.after(() => { if (existsSync(dir)) chmodSync(dir, 0o700) })
  const refused = await host.call('/product/memory/items', 'POST', { content: '写不进文件的约定 F2', type: 'reference' })
  assert.ok(refused.status >= 400, JSON.stringify(refused))
  assert.deepEqual(listItems(host.home).map(item => item.content), ['先写入的约定 F1'], '表里没有这条')
  assert.equal(readFileSync(join(dir, '_inbox.md'), 'utf8'), before, '文件不变')
  chmodSync(dir, 0o700)
  assert.equal((await host.call('/product/memory/items', 'POST', { content: '恢复后写入 F3', type: 'reference' })).status, 201)
  inLine(host.home, '恢复后照常')
  assert.ok(database(host.home))
})

test('整理合并写入的新条目、待确认选“保留原记忆”、凭据被拒收的写入之后，文件与表照样一致且不含凭据', async t => {
  const host = await consolidationHost(t)
  const { call } = host
  for (const content of ['周报写结论 M1', '周报先写结论 M2']) host.add(content)
  host.answer(call => merges([{ from: candidateIds(call), content: '周报先写结论再写细节 M3', type: 'feedback', durability: 'permanent' }]))
  await host.consolidate()
  assert.ok(filed(host.home).some(item => item.content === '周报先写结论再写细节 M3'), '合并出的新条目写进了文件')
  inLine(host.home, '整理合并')
  const original = (await call('/product/memory/items', 'POST', { content: '原记忆 K1', type: 'reference' })).data.item
  const pending = createItem(host.home, { content: '待确认版本 K1', type: 'reference' }, { origin: 'auto', pendingOf: original.id }).item
  await call(`/product/memory/pending/${pending.id}/resolve`, 'POST', { choice: 'keep', version: original.version })
  inLine(host.home, '保留原记忆')
  const secret = `sk-${'a'.repeat(32)}`
  const refused = await call('/product/memory/items', 'POST', { content: secret, type: 'project' })
  assert.ok(refused.status >= 400)
  inLine(host.home, '凭据拒收')
  assert.ok(!readdirSync(join(host.home, 'memory'), { recursive: true }).some(name => name.endsWith('.tmp')), '没有残留的临时文件')
})

test('编辑失败、跨范围移动时目标目录写不进去：整次写入回滚，两个范围的文件都与表一致', { skip: process.getuid?.() === 0 && 'root 不受目录权限限制' }, async t => {
  const host = await extractionHost(t)
  const item = (await host.call('/product/memory/items', 'POST', { content: '要移动的约定 X1', type: 'reference' })).data.item
  await host.call('/product/memory/items', 'POST', { content: '目标工作区已有的约定 X2', type: 'reference', workspace: '/w/target' })
  const target = join(host.home, 'memory', dirOf('/w/target')), account = join(host.home, 'memory', 'account')
  const before = { account: readFileSync(join(account, '_inbox.md'), 'utf8'), target: readFileSync(join(target, '_inbox.md'), 'utf8') }
  chmodSync(target, 0o500)
  t.after(() => { if (existsSync(target)) chmodSync(target, 0o700) })
  const moved = await host.call(`/product/memory/items/${item.id}`, 'PATCH', { workspace: '/w/target', version: item.version })
  assert.ok(moved.status >= 400, JSON.stringify(moved))
  assert.equal(listItems(host.home).find(entry => entry.id === item.id).workspace, null, '表里没有移动')
  assert.equal(readFileSync(join(account, '_inbox.md'), 'utf8'), before.account, '源范围的文件回到写入前')
  assert.equal(readFileSync(join(target, '_inbox.md'), 'utf8'), before.target)
  chmodSync(account, 0o500)
  t.after(() => { if (existsSync(account)) chmodSync(account, 0o700) })
  const edited = await host.call(`/product/memory/items/${item.id}`, 'PATCH', { content: '改不进文件 X1', version: item.version })
  assert.ok(edited.status >= 400)
  assert.equal(listItems(host.home).find(entry => entry.id === item.id).content, '要移动的约定 X1')
  chmodSync(account, 0o700); chmodSync(target, 0o700)
  inLine(host.home, '恢复权限后')
})
