// ADR-0006, ticket 07: consolidation files the items of each scope's inbox into domains and topics.
// The auxiliary model answers operations; the plugin checks the whole answer, applies it, and the
// items move from _inbox.md to <domain>.md under their topic, where the index and `read` find them.
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { consolidationHost, inputOf } from './test-support/consolidation-host.mjs'
import { memoryTool, systemPromptOf } from './test-support/extraction-host.mjs'
import { listItems } from './store/memory.mjs'

const account = home => join(home, 'memory', 'account')
const files = home => existsSync(account(home)) ? readdirSync(account(home)).filter(name => name.endsWith('.md')).sort() : []
const filings = host => host.calls.filter(call => call.purpose === 'memory-filing')
const idsIn = call => [...inputOf(call).split('新记忆：')[1].matchAll(/^\[([^\]]+)\]/gm)].map(match => match[1])

/** A filing answer: `plan` maps an item's content marker to `[domain slug, topic]`. */
const answer = (domains, plan) => call => JSON.stringify({ domains, merge: [],
  assign: idsIn(call).map(id => ({ id, ...plan(inputOf(call).split('\n').find(line => line.startsWith(`[${id}]`))) })) })
const DOMAINS = [{ slug: 'reporting', name: '汇报与写作', keywords: '周报、月报、日报' }, { slug: 'dev-process', name: '研发流程', keywords: '代码评审、提交规范、合并' }]
const byMarker = line => /周报|月报/.test(line) ? { domain: 'reporting', topic: '周报与月报' } : { domain: 'dev-process', topic: '代码评审' }

test('整理把 inbox 的条目归入领域与主题：条目从 _inbox.md 移到 <领域>.md 的主题小节，索引列出领域和主题，带 topic 的 read 只读并只计这一节', async t => {
  const host = await consolidationHost(t)
  const weekly = host.add('周报每周五发 F1', { type: 'reference' }), monthly = host.add('月报先写 KPI F2', { type: 'reference' })
  const review = host.add('代码评审两人通过才合并 F3', { type: 'reference' })
  host.file(answer(DOMAINS, byMarker))
  const run = await host.consolidate()
  assert.equal(run.status, 'done', run.error ?? '')
  assert.deepEqual(files(host.home), ['dev-process.md', 'reporting.md'], 'inbox 清空后文件删除')
  const text = readFileSync(join(account(host.home), 'reporting.md'), 'utf8')
  assert.match(text, /^---\ndomain: 汇报与写作\nkeywords: 周报、月报、日报\ntopics: 周报与月报\n---\n\n## 周报与月报\n/)
  assert.ok(text.includes('F1') && text.includes('F2') && !text.includes('F3'))
  const system = systemPromptOf(host)
  assert.match(system, /- 汇报与写作 · 2 条 · 主题：周报与月报 → account\/reporting\.md/)
  assert.match(system, /- 研发流程 · 1 条 · 主题：代码评审 → account\/dev-process\.md/)
  assert.ok(!system.includes('新记忆'), '没有 inbox 了')
  const read = await memoryTool(host, { action: 'read', path: 'account/reporting.md', topic: '周报与月报' })
  assert.ok(read.text.includes('F1') && read.text.includes('F2'))
  const uses = Object.fromEntries(listItems(host.home).map(item => [item.id, item.useCount]))
  assert.deepEqual([uses[weekly], uses[monthly], uses[review]], [1, 1, 0], '只给读到的那一节计数')
  const found = await memoryTool(host, { action: 'search', query: '代码评审' })
  assert.deepEqual(found.files, [{ path: 'account/dev-process.md', domain: '研发流程', topics: ['代码评审'], hits: 1 }])
})

test('请求里有现有领域与主题（只有一两条的主题附原文，多条的不附），新记忆列在最后；第二次整理只送新的 inbox 条目', async t => {
  const host = await consolidationHost(t)
  const items = ['周报每周五发 R1', '周报写结论 R2', '周报写风险 R3', '代码评审两人通过 R4'].map(text => host.add(text, { type: 'reference' }))
  host.file(answer(DOMAINS, byMarker))
  await host.consolidate()
  const later = host.add('月报先写 KPI R5', { type: 'reference' })
  await host.consolidate()
  const [first, second] = filings(host)
  assert.deepEqual(idsIn(first).sort(), [...items].sort())
  assert.deepEqual(idsIn(second), [later])
  const known = inputOf(second).split('新记忆：')[0]
  assert.match(known, /领域 slug=reporting｜汇报与写作/)
  assert.match(known, /主题 周报与月报｜3 条/)
  assert.ok(!known.includes('R1'), '三条的主题不附原文')
  assert.ok(known.includes('代码评审两人通过 R4'), '一条的主题附原文，便于合并')
})

for (const [label, bad] of [
  ['名字里有具体数值', { domains: [{ slug: 'reporting', name: '周报 17 点前', keywords: '周报' }] }],
  ['名字里有括号取值', { topic: '发布窗口（周二）' }],
  ['名字照抄记忆原文', { topic: '周报每周五下午五点前发出' }],
  ['slug 不合格', { domains: [{ slug: 'Reporting!', name: '汇报', keywords: '周报' }] }],
  ['漏掉一条', { drop: true }],
  ['指向不存在的领域', { domain: 'nowhere' }],
  ['名字里有版本号', { topic: 'Java17 规范' }],
  ['名字里写了时间', { topic: '周五下午发周报' }],
  ['slug 以 -数字 结尾', { domains: [{ slug: 'reporting-2', name: '汇报', keywords: '周报、月报、日报' }], domain: 'reporting-2' }],
  ['同一条归入两次', { duplicate: true }],
  ['id 不在这批新记忆里', { unknown: true }],
  ['合并不存在的主题', { merge: [{ domain: 'reporting', from: ['没有这个主题'], into: '周报与月报' }] }],
]) {
  test(`回复不合格（${label}）时整份拒收：条目留在 inbox，记录失败与原因，下次整理再送`, async t => {
    const host = await consolidationHost(t)
    host.add('周报每周五下午五点前发出 B1', { type: 'reference' })
    host.add('代码评审两人通过 B2', { type: 'reference' })
    host.file(call => {
      const ids = idsIn(call)
      const listed = bad.drop ? ids.slice(1) : bad.duplicate ? [...ids, ids[0]] : bad.unknown ? [...ids.slice(1), 'not-in-this-batch'] : ids
      return JSON.stringify({ domains: bad.domains ?? DOMAINS, merge: bad.merge ?? [],
        assign: listed.map(id => ({ id, domain: bad.domain ?? 'reporting', topic: bad.topic ?? '周报与月报' })) })
    })
    const run = await host.consolidate()
    assert.equal(run.status, 'failed')
    assert.match(run.error, /归入领域结果不合格：(?!provider_error)\S/, '记下违反了哪条规则')
    assert.deepEqual(files(host.home), ['_inbox.md'])
    assert.ok(listItems(host.home).every(item => item.status === 'active'))
    host.file(answer(DOMAINS, byMarker))
    assert.equal((await host.consolidate()).status, 'done')
    assert.ok(!files(host.home).includes('_inbox.md'))
  })
}

test('合并主题：只有一条的主题并进同领域的另一个主题；领域里的条目都没了，文件和领域一起删除', async t => {
  const host = await consolidationHost(t)
  const one = host.add('周报写结论 M1', { type: 'reference' }), two = host.add('月报写 KPI M2', { type: 'reference' })
  host.file(answer(DOMAINS, line => line.includes('M1') ? { domain: 'reporting', topic: '周报' } : { domain: 'reporting', topic: '月报' }))
  await host.consolidate()
  assert.match(readFileSync(join(account(host.home), 'reporting.md'), 'utf8'), /topics: (周报、月报|月报、周报)\n/)
  host.add('日报只列变化 M3', { type: 'reference' })
  host.file(call => JSON.stringify({ domains: [], merge: [{ domain: 'reporting', from: ['周报', '月报'], into: '周报与月报' }],
    assign: idsIn(call).map(id => ({ id, domain: 'reporting', topic: '周报与月报' })) }))
  await host.consolidate()
  const text = readFileSync(join(account(host.home), 'reporting.md'), 'utf8')
  assert.match(text, /topics: 周报与月报\n/)
  assert.equal(text.match(/^## /gm).length, 1)
  for (const id of [one, two]) await host.call(`/product/memory/items/${id}?version=${listItems(host.home).find(item => item.id === id).version}`, 'DELETE')
  const [last] = listItems(host.home).filter(item => item.status === 'active')
  await host.call(`/product/memory/items/${last.id}?version=${last.version}`, 'DELETE')
  assert.deepEqual(files(host.home), [], '领域空了文件删除')
})

test('一个领域超过 4000 字时按主题拆成多个文件，文件头标明（1/2）', async t => {
  const host = await consolidationHost(t)
  const long = n => `约定 S${n}：` + '记录发布与排查步骤，'.repeat(45)
  for (let n = 0; n < 10; n++) host.add(long(n), { type: 'reference' })
  host.file(answer([DOMAINS[1]], line => ({ domain: 'dev-process', topic: `主题${'甲乙丙丁戊'[Number(line.match(/S(\d+)/)[1]) % 5]}` })))
  await host.consolidate()
  const names = files(host.home)
  assert.ok(names.length >= 2 && names.every(name => /^dev-process-\d+\.md$/.test(name)), names.join(','))
  for (const [index, name] of names.entries()) {
    const text = readFileSync(join(account(host.home), name), 'utf8')
    assert.ok(text.length <= 4000 || text.match(/^## /gm).length === 1, `${name} ${text.length}`)
    assert.match(text, new RegExp(`^---\\ndomain: 研发流程（${index + 1}/${names.length}）\\n`))
  }
  const topics = names.flatMap(name => readFileSync(join(account(host.home), name), 'utf8').match(/^## .+$/gm))
  assert.equal(new Set(topics).size, topics.length, '一个主题不会被拆到两个文件里')
})

test('整理不能调用模型时不归入：条目留在 inbox，索引照常可用', async t => {
  const host = await consolidationHost(t, { route: false })
  host.add('周报每周五发 N1', { type: 'reference' })
  const run = await host.consolidate()
  assert.equal(run.status, 'skipped')
  assert.equal(filings(host).length, 0)
  assert.match(systemPromptOf(host), /新记忆 · 1 条 → account\/_inbox\.md/)
})

test('请求在途时条目被改动：这条不归入，留在 inbox；其余照常归入', async t => {
  const host = await consolidationHost(t)
  const moved = host.add('周报每周五发 I1', { type: 'reference' }), kept = host.add('代码评审两人通过 I2', { type: 'reference' })
  host.file(async call => {
    const row = listItems(host.home).find(item => item.id === moved)
    // The user edits I1 while the filing request is out.
    const edited = await host.call(`/product/memory/items/${moved}`, 'PATCH', { content: '周报每周五下午发 I1', version: row.version })
    assert.equal(edited.status, 200)
    return answer(DOMAINS, byMarker)(call)
  })
  await host.consolidate()
  const rows = Object.fromEntries(listItems(host.home).map(item => [item.id, item]))
  assert.equal(rows[moved].content, '周报每周五下午发 I1')
  assert.ok(files(host.home).includes('_inbox.md'), '改过的那条留在 inbox')
  assert.ok(readFileSync(join(account(host.home), '_inbox.md'), 'utf8').includes('I1'))
  assert.ok(readFileSync(join(account(host.home), 'dev-process.md'), 'utf8').includes('I2'))
  void kept
})
