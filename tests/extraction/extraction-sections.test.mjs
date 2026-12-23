import test from 'node:test'
import assert from 'node:assert/strict'
import { parseExtraction } from '../../extraction/prompt.mjs'

const candidate = (content, extra = {}) => ({ content, why: '半年后仍然有用', ...extra })

test('四区块解析要求完整结构，并把参考线索与可持久化候选分开', () => {
  const result = parseExtraction(JSON.stringify({
    'Preference signals': [candidate('偏好先给结论', { type: 'feedback' })],
    'Reusable knowledge': [candidate('项目使用 pnpm', { type: 'project', projectScoped: true })],
    'Failures and how to do differently': [candidate('只描述失败', { howToDoDifferently: '以后先运行定向测试' })],
    References: [{ kind: 'command', value: 'npm test', why: '回归验证' }],
  }))
  assert.deepEqual(result.operations.map(operation => [operation.type, operation.content]), [
    ['feedback', '偏好先给结论'], ['project', '项目使用 pnpm'], ['feedback', '以后先运行定向测试'],
  ])
  assert.deepEqual(result.references, [{ kind: 'command', value: 'npm test', why: '回归验证' }])
})

test('没有未来可执行做法的失败候选被过滤，含凭据或缺字段的参考区块被拒绝', () => {
  const payload = {
    'Preference signals': [],
    'Reusable knowledge': [],
    'Failures and how to do differently': [candidate('只描述失败')],
    References: [{ kind: 'source', value: 'apiKey: sk-12345678901234567890', why: '敏感线索' }],
  }
  assert.throws(() => parseExtraction(JSON.stringify(payload)), error => error.code === 'INVALID_SHAPE')
  payload.References = [{ kind: 'source', value: '安全线索' }]
  assert.throws(() => parseExtraction(JSON.stringify(payload)), error => error.code === 'INVALID_SHAPE')
  payload.References = [{ kind: 'source', value: 42, why: '字段类型错误' }]
  assert.throws(() => parseExtraction(JSON.stringify(payload)), error => error.code === 'INVALID_SHAPE')
  payload.References = []
  payload['Failures and how to do differently'] = [candidate('', { howToDoDifferently: '以后先运行定向测试' })]
  assert.deepEqual(parseExtraction(JSON.stringify(payload)).operations, [])
  payload['Preference signals'] = [candidate('更新后的偏好', { op: 'update' })]
  assert.deepEqual(parseExtraction(JSON.stringify(payload)).operations, [])
})

test('缺少任一区块时拒绝完整结果，旧 operations 格式仍可读取', () => {
  assert.throws(() => parseExtraction(JSON.stringify({
    'Preference signals': [], 'Reusable knowledge': [], References: [],
  })), error => error.code === 'INVALID_SHAPE')
  assert.deepEqual(parseExtraction(JSON.stringify({ operations: [{ op: 'skip', why: '临时要求' }] })).operations, [{ op: 'skip' }])
})
