// Automatic extraction (ticket 06): what one idle session sends as its auxiliary request and
// what the returned operations leave in memory. Triggers and skips are in extraction.test.mjs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { extractionHost, fakeSession, ops, until } from '../support/extraction-host.mjs'
import { createItem, getItem, listItems } from '../../store/memory.mjs'
import { searchMemories } from '../../store/search.mjs'
import { writePolicy } from '../../store/policy.mjs'

const PREF = '以后日报都别写总结了，只列今天具体改了哪些地方就行，这个习惯一直保持下去'
const count = (text, marker) => text.split(marker).length - 1
const text = call => call.messages.map(message => message.content.map(block => block.text).join('')).join('\n')
const efforts = (...ids) => ({ reasoning: { efforts: ids.map(id => ({ id, name: id })) } })

test('空闲后发一次提取请求：固定指令在前，带用户、助手和工具证据及发送时间，关闭思考，输出上限 1000、带会话归属', async t => {
  const host = await extractionHost(t, { models: { 'chat-model': efforts('off', 'low', 'high') } })
  const s = fakeSession(host)
  const sent = Date.parse('2026-12-04T09:30:00+08:00')
  s.turn(`${PREF} M1`, '收到，以后日报只列变化 AR1', { time: sent, extra: [
    ['tool/call', { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{"command":"echo TC1"}' }],
    ['tool/result', { turn: 1, step: 1, message: { role: 'tool', content: [{ type: 'text', text: 'TR1' }], toolCallId: 'c1', source: { kind: 'tool' } } }],
    ['user/message', { role: 'user', content: [{ type: 'text', text: '注入的指令文档 ID1' }], source: { kind: 'dsh-agent-instructions' } }],
  ] })
  await until(() => host.calls.length, '提取请求')
  await new Promise(done => setTimeout(done, 100))
  assert.equal(host.calls.length, 1, '一次空闲只发一次提取请求')
  const [call] = host.calls
  assert.match(call.system, /"operations"/)
  assert.match(call.system, /绝对日期/)
  const input = text(call)
  for (const marker of ['M1', 'AR1']) assert.equal(count(input, marker), 1, marker)
  for (const marker of ['TC1', 'TR1']) assert.equal(count(input + call.system, marker), 1, marker)
  assert.equal(count(input + call.system, 'ID1'), 0, '注入的指令文档仍被排除')
  assert.match(input, /工具：bash/)
  assert.match(input, /工具输出 c1/)
  assert.match(input, /\[工具证据 /)
  // Sent at 09:30 in the Host's zone; the request names the zone and the offset.
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  assert.ok(input.includes(zone), input)
  const local = new Date(sent - new Date(sent).getTimezoneOffset() * 60000).toISOString().slice(0, 16).replace('T', ' ')
  assert.ok(input.includes(local), `${local} 不在请求中：${input}`)
  assert.deepEqual([call.provider, call.model, call.maxTokens, call.reasoningEffort, call.sessionId], ['loop', 'chat-model', 1000, 'off', s.session.id])
  assert.equal(typeof call.purpose, 'string')
  assert.ok(Buffer.byteLength(call.system + input) <= 32768)
})

test('四区块输出映射到记忆语义：References 只作为证据，不创建独立类型；不可复用的失败被过滤', async t => {
  const host = await extractionHost(t)
  host.reply(() => JSON.stringify({
    'Preference signals': [{ content: '回答先给结论再展开 S1', why: '长期协作偏好', projectScoped: false }],
    'Reusable knowledge': [{ content: '该项目使用 pnpm 管理依赖 S2', why: '项目事实', type: 'project', projectScoped: true }],
    'Failures and how to do differently': [
      { content: '以后先运行定向测试再修改 F1', howToDoDifferently: '以后先运行定向测试再修改 F1', why: '可复用的失败经验', projectScoped: true },
      { content: '这次浪费了时间 F2', why: '没有未来做法', projectScoped: true },
    ],
    References: [{ kind: 'command', value: 'npm test', why: '验证命令' }],
  }))
  const s = fakeSession(host)
  s.turn('请记住这次项目经验，之后在所有类似工作中一直按照这些可复用的方式执行')
  const rows = await until(() => listItems(host.home).length === 3 && listItems(host.home), '四区块候选写入')
  const byContent = content => rows.find(row => row.content === content)
  assert.deepEqual(['回答先给结论再展开 S1', '该项目使用 pnpm 管理依赖 S2', '以后先运行定向测试再修改 F1']
    .map(content => [byContent(content).content, byContent(content).type, byContent(content).scope, byContent(content).isCore, byContent(content).workspace]), [
      ['回答先给结论再展开 S1', undefined, 'account', true, null],
      ['该项目使用 pnpm 管理依赖 S2', undefined, 'workspace', false, '/w1'],
      ['以后先运行定向测试再修改 F1', undefined, 'workspace', false, '/w1'],
    ])
  assert.equal(rows.some(row => row.type === 'reference'), false)
  assert.equal(rows.some(row => row.content.includes('F2')), false)
  assert.equal(host.calls.length, 1)
  assert.match(host.calls[0].system, /Preference signals/)
  assert.match(host.calls[0].system, /References/)
  fakeSession(host).turn('请继续处理后续工作，并参考之前保存的验证线索完成相同类型的任务')
  await until(() => host.calls.length === 2, '后续提取读取参考线索')
  assert.match(text(host.calls[1]), /npm test/)
  assert.match(text(host.calls[1]), /参考线索/)
})

test('模型不能关闭思考时用最低推理档位；不支持推理档位的模型不带档位', async t => {
  const host = await extractionHost(t, { models: { 'think-model': efforts('low', 'high') } })
  fakeSession(host, { model: 'think-model' }).turn(PREF)
  fakeSession(host, { model: 'plain-model' }).turn(PREF)
  await until(() => host.calls.length === 2, '两个提取请求')
  const byModel = Object.fromEntries(host.calls.map(call => [call.model, call.reasoningEffort]))
  assert.deepEqual(byModel, { 'think-model': 'low', 'plain-model': undefined })
})

test('返回 add 后写入一条自动记住的条目，来源为该会话；skip 与说不出理由的条目不写入', async t => {
  const host = await extractionHost(t)
  host.reply(() => ops(
    { op: 'add', type: 'feedback', durability: 'permanent', projectScoped: false, content: '日报只列变化不写总结 M1', why: '长期写作偏好' },
    { op: 'skip', content: '这次回复别超过三行 T1', why: '临时要求' },
    { op: 'add', type: 'feedback', durability: 'permanent', projectScoped: false, content: '没有理由的条目 N1' }))
  const s = fakeSession(host)
  s.turn(PREF)
  const [item] = await until(() => listItems(host.home).length && listItems(host.home), '写入条目')
  await new Promise(done => setTimeout(done, 50))
  assert.deepEqual(listItems(host.home).map(row => [row.content, row.origin, row.source, row.status, row.pinned]),
    [['日报只列变化不写总结 M1', 'auto', s.session.id, 'active', false]])
  assert.equal(item.type, 'feedback')
})

test('“这个项目”类结果只绑定会话的工作区；临时条目带到期时间', async t => {
  const host = await extractionHost(t)
  host.reply(() => ops(
    { op: 'add', type: 'project', durability: 'permanent', projectScoped: true, content: '这个项目的提交信息用英文 P1', why: '项目约定' },
    { op: 'add', type: 'project', durability: 'temporary', expiresAt: '2026-12-09T23:59:00+08:00', projectScoped: false, content: '2026-12-09 前交季度报告 M3', why: '有截止日期的事项' }))
  writePolicy(host.home, 'session-ws', true, '/policy/ws')
  fakeSession(host, { id: 'session-ws', cwd: '/header/ws' }).turn(PREF)
  await until(() => listItems(host.home).length === 2, '两条写入')
  const rows = Object.fromEntries(listItems(host.home).map(row => [row.content.split(' ').at(-1), row]))
  assert.equal(rows.P1.workspace, '/policy/ws')
  assert.deepEqual([rows.M3.workspace, rows.M3.durability, rows.M3.expiresAt], [null, 'temporary', '2026-12-09T15:59:00.000Z'])
})

test('提取请求带上“关于我”与最相近的已有记忆（最多 20 条）；“关于我”里逐字已有的事实不写入', async t => {
  const host = await extractionHost(t, { about: '# 用户设定\n我在华东区负责渠道 AB1\n' })
  for (let i = 1; i <= 25; i++) createItem(host.home, { content: `日报格式偏好第 ${i} 条 K${String(i).padStart(2, '0')}`, type: 'feedback' })
  host.reply(() => ops({ op: 'add', type: 'user', durability: 'permanent', projectScoped: false, content: ' 我在华东区负责渠道 AB1 ', why: '身份背景' }))
  fakeSession(host).turn(`${PREF}，日报格式也照这个来`)
  await until(() => host.calls.length, '提取请求')
  await new Promise(done => setTimeout(done, 50))
  const input = text(host.calls[0])
  assert.equal(count(input, 'AB1'), 1)
  const known = input.match(/K\d\d/g) ?? []
  assert.ok(known.length >= 1 && known.length <= 20, `相近记忆 ${known.length} 条`)
  assert.equal(listItems(host.home).filter(row => row.content.includes('AB1')).length, 0)
})

test('update 改写非 pinned 条目且不把它变成 pinned；指向 pinned 条目时另存待确认，确认前检索不到', async t => {
  const host = await extractionHost(t)
  const auto = createItem(host.home, { content: '周报用列表 E1', type: 'feedback' }, { origin: 'auto', source: 'old' }).item
  const pinned = createItem(host.home, { content: '汇报用列表 PA', type: 'feedback' }).item
  host.reply(() => ops(
    { op: 'update', targetId: auto.id, type: 'feedback', durability: 'permanent', projectScoped: false, content: '周报用表格 E2', why: '更新的偏好' },
    { op: 'update', targetId: pinned.id, type: 'feedback', durability: 'permanent', projectScoped: false, content: '汇报用表格 PB', why: '新的汇报偏好' }))
  fakeSession(host).turn(PREF)
  await until(() => getItem(host.home, auto.id).content === '周报用表格 E2', '非 pinned 条目被改写')
  await until(() => listItems(host.home).some(row => row.status === 'pending'), '待确认条目')
  assert.equal(getItem(host.home, auto.id).pinned, false)
  assert.equal(getItem(host.home, pinned.id).content, '汇报用列表 PA')
  const pending = listItems(host.home).find(row => row.status === 'pending')
  assert.deepEqual([pending.content, pending.origin, pending.pendingOf], ['汇报用表格 PB', 'auto', pinned.id])
  assert.deepEqual(searchMemories(host.home, { query: '汇报 表格 PB', limit: 20 }).map(row => row.id).includes(pending.id), false)
})
