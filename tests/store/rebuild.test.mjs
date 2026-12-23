// ADR-0006, ticket 08: after every 5 filings of a scope, the next consolidation rebuilds that scope's
// directory. The auxiliary model sees the domains and topics (names, counts, a sample or two) as T
// numbers, never every item, and answers the whole new directory: domains, and where each topic goes.
// Items move with their topic; the run record counts what changed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { consolidationHost, inputOf } from '../support/consolidation-host.mjs'
import { listItems } from '../../store/memory.mjs'
import { database } from '../../store/db.mjs'

const account = home => join(home, 'memory', 'account')
const files = home => existsSync(account(home)) ? readdirSync(account(home)).filter(name => name.endsWith('.md')).sort() : []
const rebuilds = host => host.calls.filter(call => call.purpose === 'memory-rebuild')
/** The T number the rebuild request gives topic `topic`. */
const ref = (call, topic) => inputOf(call).match(new RegExp(`^- (T\\d+) ${topic}｜`, 'm'))?.[1]
const DOMAINS = [{ slug: 'reporting', name: '汇报与写作', keywords: '周报、月报、日报' }, { slug: 'dev-process', name: '研发流程', keywords: '代码评审、提交规范、合并' }]

/** Five runs that each file one item into its own small topic: 周报甲 … 周报戊 in reporting, one review item in dev-process. */
async function fiveFilings(host) {
  const ids = []
  host.file(call => JSON.stringify({ domains: DOMAINS, merge: [], assign: [...inputOf(call).split('新记忆：')[1].matchAll(/^\[([^\]]+)\] \S+ · (.*)$/gm)]
    .map(([, id, text]) => text.includes('评审') ? { id, domain: 'dev-process', topic: '代码评审' } : { id, domain: 'reporting', topic: `周报${text.match(/[甲乙丙丁戊]/)[0]}` }) }))
  for (const [index, mark] of [...'甲乙丙丁戊'].entries()) {
    ids.push(host.add(`周报${mark}的写法 W${index}`, { type: 'reference' }))
    if (index === 0) ids.push(host.add('代码评审两人通过 W9', { type: 'reference' }))
    const run = await host.consolidate()
    assert.equal(run.status, 'done', run.error ?? '')
  }
  return ids
}

test('第 5 次归入之后的那次整理重排该范围：请求里只有主题（编号、条数、一两条样例），条目随主题移动，内容与元数据不变，整理记录写明调整', async t => {
  const host = await consolidationHost(t)
  const ids = await fiveFilings(host)
  assert.equal(rebuilds(host).length, 0, '第 5 次归入的那次整理不重排')
  const before = Object.fromEntries(listItems(host.home).map(item => [item.id, item]))
  host.rebuild(call => JSON.stringify({ domains: [{ slug: 'writing', name: '写作规范', keywords: '周报、评审、写法' }],
    topics: [{ from: [...'甲乙丙丁戊'].map(mark => ref(call, `周报${mark}`)), domain: 'writing', topic: '周报写法' },
      { from: [ref(call, '代码评审')], domain: 'writing', topic: '评审规则' }] }))
  const run = await host.consolidate()
  assert.equal(run.status, 'done', run.error ?? '')
  const [request] = rebuilds(host)
  assert.ok(request, '第 6 次整理重排')
  const input = inputOf(request)
  assert.match(input, /^- T\d+ 周报甲｜1 条$/m)
  assert.ok(!ids.some(id => input.includes(id)), '请求里没有条目 id')
  assert.ok(input.includes('周报甲的写法 W0'), '小主题附样例')
  assert.deepEqual(run.rebuild, { scopes: 1, domains: { added: 0, merged: 1, renamed: 1 }, topics: { merged: 4, renamed: 1 } })
  assert.deepEqual(files(host.home), ['writing.md'])
  const text = readFileSync(join(account(host.home), 'writing.md'), 'utf8')
  assert.match(text, /^---\ndomain: 写作规范\n/)
  assert.equal(text.match(/^## /gm).length, 2)
  for (const item of listItems(host.home)) {
    const { content, type, version, updatedAt, useCount, pinned } = before[item.id]
    assert.deepEqual([item.content, item.type, item.version, item.updatedAt, item.useCount, item.pinned], [content, type, version, updatedAt, useCount, pinned])
    assert.equal(text.split(item.content).length, 2, `${item.content} 只出现一次`)
  }
  // The count starts again: the next filings do not rebuild until five more.
  host.add('周报己的写法 W6', { type: 'reference' })
  host.file(call => JSON.stringify({ domains: [], merge: [], assign: [...inputOf(call).split('新记忆：')[1].matchAll(/^\[([^\]]+)\]/gm)].map(([, id]) => ({ id, domain: 'writing', topic: '周报写法' })) }))
  await host.consolidate()
  assert.equal(rebuilds(host).length, 1)
})

test('归入计数持久化：插件重启后不清零，第 5 次归入之后的整理仍然重排', async t => {
  const host = await consolidationHost(t)
  await fiveFilings(host)
  const count = database(host.home).prepare("SELECT value FROM meta WHERE key = 'filings_since_rebuild:'").get()?.value
  assert.equal(count, '5')
  await host.restart()
  await host.consolidate()
  assert.equal(rebuilds(host).length, 1)
})

for (const [label, answer] of [
  ['漏掉一个主题', call => ({ domains: DOMAINS, topics: [{ from: [ref(call, '周报甲')], domain: 'reporting', topic: '周报写法' }] })],
  ['同一个主题列了两次', call => ({ domains: DOMAINS, topics: [...'甲乙丙丁戊', '甲'].map(mark => ({ from: [ref(call, `周报${mark}`)], domain: 'reporting', topic: `周报${mark}` }))
    .concat({ from: [ref(call, '代码评审')], domain: 'dev-process', topic: '代码评审' }) })],
  ['名字含具体取值', call => ({ domains: DOMAINS, topics: [{ from: [...'甲乙丙丁戊'].map(mark => ref(call, `周报${mark}`)), domain: 'reporting', topic: '周五前发周报' },
    { from: [ref(call, '代码评审')], domain: 'dev-process', topic: '代码评审' }] })],
  ['指向没列出的领域', call => ({ domains: [DOMAINS[0]], topics: [{ from: [...'甲乙丙丁戊'].map(mark => ref(call, `周报${mark}`)), domain: 'reporting', topic: '周报写法' },
    { from: [ref(call, '代码评审')], domain: 'dev-process', topic: '代码评审' }] })],
  ['不是 JSON', () => '先合并周报'],
]) {
  test(`重排结果不合格（${label}）时整体拒收：领域与主题不变，记录原因，下次整理再试`, async t => {
    const host = await consolidationHost(t)
    await fiveFilings(host)
    const directory = () => files(host.home).map(name => readFileSync(join(account(host.home), name), 'utf8'))
    const before = directory()
    host.rebuild(call => { const value = answer(call); return typeof value === 'string' ? value : JSON.stringify(value) })
    const run = await host.consolidate()
    assert.equal(run.status, 'failed')
    assert.match(run.error, /重排领域与主题结果不合格：\S/)
    assert.equal(run.rebuild, null)
    assert.deepEqual(directory(), before)
    await host.consolidate()
    assert.equal(rebuilds(host).length, 2, '计数没清零，下次再试')
  })
}

test('重排受与归入相同的约束：不能调用模型时不重排，计数保留', async t => {
  const host = await consolidationHost(t)
  await fiveFilings(host)
  host.rebuild(() => { throw new Error('不该发出重排请求') })
  host.disableModel()
  const run = await host.consolidate()
  assert.equal(run.status, 'skipped')
  assert.equal(rebuilds(host).length, 0)
  assert.equal(database(host.home).prepare("SELECT value FROM meta WHERE key = 'filings_since_rebuild:'").get()?.value, '5')
})

test('请求在途时条目被改动：这条留在原来的领域和主题，其余随主题移动；一个领域的主题分到保留的领域和新领域时，记为合并 1、新增 1', async t => {
  const host = await consolidationHost(t)
  const ids = await fiveFilings(host)
  const edited = ids[0]
  host.rebuild(async call => {
    const row = listItems(host.home).find(item => item.id === edited)
    assert.equal((await host.call(`/product/memory/items/${edited}`, 'PATCH', { content: '周报甲的写法改过 W0', version: row.version })).status, 200)
    return JSON.stringify({ domains: [...DOMAINS, { slug: 'weekly', name: '周报', keywords: '周报、写法、模板' }],
      topics: [{ from: [ref(call, '周报甲'), ref(call, '周报乙')], domain: 'dev-process', topic: '周报写法' },
        { from: [...'丙丁戊'].map(mark => ref(call, `周报${mark}`)), domain: 'weekly', topic: '周报模板' },
        { from: [ref(call, '代码评审')], domain: 'dev-process', topic: '代码评审' }] })
  })
  const run = await host.consolidate()
  assert.equal(run.status, 'done', run.error ?? '')
  assert.deepEqual(run.rebuild.domains, { added: 1, merged: 1, renamed: 0 })
  const text = name => readFileSync(join(account(host.home), name), 'utf8')
  assert.deepEqual(files(host.home), ['dev-process.md', 'reporting.md', 'weekly.md'], '改过的那条让原领域留着')
  assert.match(text('reporting.md'), /## 周报甲\n[\s\S]*周报甲的写法改过 W0/)
  assert.ok(text('dev-process.md').includes('周报乙的写法 W1') && !text('dev-process.md').includes('W0'))
  assert.ok(text('weekly.md').includes('周报丙的写法 W2'))
})
