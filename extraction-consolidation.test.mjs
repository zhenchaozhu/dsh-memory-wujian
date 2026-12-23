import test from 'node:test'
import assert from 'node:assert/strict'
import { consolidationHost, candidateIds, fileAll, inputOf, keepAll, merges, PURPOSE, FILING, REBUILD } from './test-support/consolidation-host.mjs'
import { fakeSession, until } from './test-support/extraction-host.mjs'
import { listItems } from './store/memory.mjs'
import { saveReferenceHints } from './store/extraction-references.mjs'

const extracted = JSON.stringify({
  'Preference signals': [
    { content: '日报先给结论再列变化 C1', why: '长期协作偏好' },
    { content: '日报先给结论再列变化 C2', why: '长期协作偏好' },
  ],
  'Reusable knowledge': [],
  'Failures and how to do differently': [],
  References: [{ kind: 'command', value: 'npm test', why: '验证候选' }],
})

test('四区块候选进入现有第二阶段 consolidation，并由整理合并为长期条目', async t => {
  const host = await consolidationHost(t, { consolidation: { similarityThreshold: 0.1 } })
  let requestedIds = []
  host.reply(options => options.purpose === PURPOSE ? (requestedIds = candidateIds(options), merges([{ from: requestedIds,
    content: '日报先给结论再列变化 C', type: 'feedback', durability: 'permanent' }])) : options.purpose === FILING ? fileAll(options)
    : options.purpose === REBUILD ? keepAll(options) : extracted)
  const session = fakeSession(host)
  session.turn('请长期记住这两个相同方向的日报协作偏好，并用于之后的类似工作')
  const candidates = await until(() => listItems(host.home).length === 2 && listItems(host.home), '候选写入')
  const run = await host.consolidate()
  assert.match(inputOf(host.requests()[0]), /npm test/)
  assert.equal(run.archived.similarity, 2)
  assert.equal(candidates.every(item => item.origin === 'auto'), true)
  assert.equal((await host.item(candidates[0].id)).status, 'archived')
  assert.equal((await host.item(candidates[1].id)).status, 'archived')
  assert.equal(listItems(host.home).some(item => item.content === '日报先给结论再列变化 C'), true)
})

test('consolidation 只携带当前工作区和账号级 References', async t => {
  const host = await consolidationHost(t)
  host.add('日报先给结论再列变化 A1', { workspace: '/workspace-a' })
  host.add('日报先给结论再列变化 A2', { workspace: '/workspace-a' })
  saveReferenceHints(host.home, 'session-a', null, [{ kind: 'source', value: 'account-reference', why: '账号级证据' }])
  saveReferenceHints(host.home, 'session-a', '/workspace-a', [{ kind: 'path', value: 'workspace-a-reference', why: '当前工作区证据' }])
  saveReferenceHints(host.home, 'session-a', '/workspace-b', [{ kind: 'path', value: 'same-session-other-workspace-reference', why: '其他工作区证据' }])
  saveReferenceHints(host.home, 'session-b', '/workspace-b', [{ kind: 'path', value: 'workspace-b-reference', why: '其他工作区证据' }])
  host.answer(() => merges([]))

  await host.consolidate()

  const input = inputOf(host.requests()[0])
  assert.match(input, /account-reference/)
  assert.match(input, /workspace-a-reference/)
  assert.doesNotMatch(input, /same-session-other-workspace-reference/)
  assert.doesNotMatch(input, /workspace-b-reference/)
})
