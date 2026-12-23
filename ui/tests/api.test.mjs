// The page's API client: removing the element cancels reads, but a write already sent is
// left to finish, so the client can still wait for it before creating a session.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createApi } from '../api.js'

function stubFetch(t) {
  const seen = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init) => { seen.push({ url, method: init.method, signal: init.signal ?? null, body: init.body }); return new Response(JSON.stringify({ item: { id: 'u1' } })) }
  t.after(() => { globalThis.fetch = original })
  return seen
}

test('读取带取消信号，写入不带：卸载后已发出的写入照常完成', async t => {
  const seen = stubFetch(t), controller = new AbortController()
  const api = createApi({ signal: controller.signal })
  await api.list({ q: '结论', type: '' })
  await api.settings()
  await api.settings({ models: true })
  await api.update('u1', 3, { status: 'disabled' })
  await api.forget('u1', 4)
  assert.deepEqual(seen.map(call => [call.method, call.url, call.signal === controller.signal]), [
    ['GET', '/product/memory/items?q=%E7%BB%93%E8%AE%BA', true],
    ['GET', '/product/memory/settings', true],
    ['GET', '/product/memory/settings?models=1', true],
    ['PATCH', '/product/memory/items/u1', false],
    ['DELETE', '/product/memory/items/u1?version=4', false],
  ])
  assert.deepEqual(JSON.parse(seen[3].body), { status: 'disabled', version: 3 })
})

test('待确认、已归档与整理的接口：读取带取消信号，处理、恢复、立即整理不带', async t => {
  const seen = stubFetch(t), controller = new AbortController()
  const api = createApi({ signal: controller.signal })
  await api.pending(); await api.resolvePending('q 1', 'replace', 4)
  await api.archived(); await api.restore('a1')
  await api.runs(); await api.consolidate(); await api.status()
  assert.deepEqual(seen.map(call => [call.method, call.url, call.signal === controller.signal]), [
    ['GET', '/product/memory/pending', true],
    ['POST', '/product/memory/pending/q%201/resolve', false],
    ['GET', '/product/memory/archived', true],
    ['POST', '/product/memory/archived/a1/restore', false],
    ['GET', '/product/memory/consolidation/runs', true],
    ['POST', '/product/memory/consolidation', false],
    ['GET', '/product/memory-plugin/status', true],
  ])
  assert.deepEqual(JSON.parse(seen[1].body), { choice: 'replace', version: 4 })
})

test('整理预览是读取：GET consolidation/preview，带取消信号', async t => {
  const seen = stubFetch(t), controller = new AbortController()
  await createApi({ signal: controller.signal }).previewConsolidation()
  assert.deepEqual(seen.map(call => [call.method, call.url, call.signal === controller.signal]), [['GET', '/product/memory/consolidation/preview', true]])
})

test('预览注入的索引是带取消信号的 GET，只带工作区，不指定工作区时不带参数（ADR-0006）', async t => {
  const seen = stubFetch(t), controller = new AbortController()
  const api = createApi({ signal: controller.signal })
  await api.preview('/w a')
  await api.preview('')
  assert.deepEqual(seen.map(call => [call.method, call.url, call.signal === controller.signal]), [
    ['GET', '/product/memory/preview?workspace=%2Fw+a', true],
    ['GET', '/product/memory/preview', true],
  ])
})
