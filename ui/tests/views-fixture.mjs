// Shared data and helpers for the page tests of ticket 11's views and blocks. The settings carry
// the ticket 09 contract's consolidationWindow, as the mocked API answers them.
import assert from 'node:assert/strict'
import { byClass, findAll, mountPage, press, settle, textOf } from './page-harness.mjs'
import { createStore, item } from './fake-api.mjs'
import { createWrites } from '../writes.js'

export const parts = (a, b, c, d) => ({ promptTokensNoCache: a, promptTokensCached: b, completionTokens: c, reasoningTokens: d, total: a + b + c + d })
export const SETTINGS = { provider: null, model: null, dailyLimit: 100000, idleMs: 120000,
  usage: { today: parts(40, 6, 5, 3), month: parts(1200, 300, 150, 50) },
  consolidationWindow: { start: '18:00', end: '09:00', weekends: true }, autoConsolidation: true, consolidationTime: '03:00' }
export const ORIGINAL = item({ id: 'p1', content: '汇报用列表 PA', type: 'feedback', pinned: true, version: 3 })
export const PENDING = item({ id: 'q1', content: '汇报用表格 PB', type: 'reference', status: 'pending', origin: 'auto', source: 'S1', pendingOf: 'p1' })
const MERGED = item({ id: 'm1', content: '周报用表格列出改动 S1m S2m', origin: 'consolidated' })
const ARCHIVED = [
  { id: 'a1', reason: 'similarity', targetId: 'm1', batchId: 'b1', archivedAt: '2026-12-02T01:30:00.000Z', deleteAt: '2027-01-01T01:30:00.000Z', item: item({ id: 'a1', content: '周报请用表格 S2m', origin: 'auto' }) },
  { id: 'a2', reason: 'expired', targetId: null, batchId: 'b1', archivedAt: '2026-12-02T01:31:00.000Z', deleteAt: '2027-01-01T01:31:00.000Z', item: item({ id: 'a2', content: '本周五前交发票 X3m', durability: 'temporary', expiresAt: '2026-12-01T15:59:59.000Z' }) },
]
const RUNS = [
  { id: 2, trigger: 'idle', status: 'done', startedAt: '2026-12-02T10:00:00.000Z', endedAt: '2026-12-02T10:01:00.000Z', checked: 12,
    archived: { exact: 1, expired: 1, similarity: 2, llm: 6, unused: 4, overflow: 5 }, purged: 3, rebuild: { scopes: 1, domains: { added: 1, merged: 2, renamed: 0 }, topics: { merged: 5, renamed: 1 } }, usage: { promptTokensNoCache: 240, promptTokensCached: 10, completionTokens: 60, reasoningTokens: 5 }, error: null },
  { id: 1, trigger: 'schedule', status: 'failed', startedAt: '2026-12-01T18:00:00.000Z', endedAt: '2026-12-01T18:00:05.000Z', checked: 9,
    archived: { exact: 0, expired: 0, similarity: 0, llm: 0, unused: 0, overflow: 0 }, purged: 0, usage: { promptTokensNoCache: 0, promptTokensCached: 0, completionTokens: 0, reasoningTokens: 0 }, error: '整理请求失败：timeout' },
]

/** Mount the page on `options.store`, by default one with a pending item, two archived items and two runs. */
export function open(t, options = {}) {
  const store = options.store ?? createStore([ORIGINAL, MERGED], { settings: SETTINGS, pending: [{ pending: PENDING, originalId: 'p1' }], archived: ARCHIVED, runs: RUNS })
  const writes = createWrites()
  const page = mountPage({ api: store.api(), writes, pollMs: 5, saveFile: () => {} })
  t.after(() => page.unmount())
  return { store, writes, ...page }
}
export async function until(check, what) {
  for (let i = 0; i < 200; i++) { if (check()) return; await new Promise(done => setTimeout(done, 5)); await settle() }
  assert.fail(`等待超时：${what}`)
}
/** The block (jzt-mem-card) titled `title`: the text of its h3, without what sits beside it. */
export function section(root, title) {
  const found = byClass(root, 'jzt-mem-card').find(node => findAll(node, child => child.tag === 'h3' && textOf(child).trim() === title).length)
  assert.ok(found, `找不到区块：${title}`)
  return found
}
/** The page's own tabs (记忆 / 配置). */
const pageTabs = root => findAll(root, node => node.props.role === 'tablist' && node.props['aria-label'] === '长期记忆页面')[0]
export const pageTab = (root, label) => {
  const list = pageTabs(root)
  return list && findAll(list, node => node.props.role === 'tab' && textOf(node).trim() === label)[0]
}
export async function showTab(root, label) {
  assert.ok(pageTab(root, label), `找不到标签：${label}`)
  await press(pageTab(root, label))
  assert.equal(pageTab(root, label).props['aria-selected'], 'true')
}
/** The fold button (aria-expanded) of a block. */
export const fold = card => findAll(card, node => node.tag === 'button' && 'aria-expanded' in node.props)[0]
async function expand(root, title) {
  if (pageTab(root, '配置')?.props['aria-selected'] !== 'true') await showTab(root, '配置')
  const button = fold(section(root, title))
  if (button.props['aria-expanded'] === 'false') await press(button)
  assert.equal(fold(section(root, title)).props['aria-expanded'], 'true')
}
/** Open the 配置 tab and its 高级 fold (closed by default): the daily limit, idle time and consolidation window. */
export const expandConfig = root => expand(root, '高级')
/** A memory view's name, without the count beside it. */
export const tabLabel = node => textOf(byClass(node, 'jzt-mem-tab-label')[0]).trim()
const viewTabs = root => findAll(root, node => node.props.role === 'tablist' && node.props['aria-label'] === '记忆视图')[0]
export const tab = (root, label) => {
  const list = viewTabs(root)
  return list && findAll(list, node => node.props.role === 'tab' && tabLabel(node) === label)[0]
}
export async function view(root, label) {
  assert.ok(tab(root, label), `找不到视图：${label}`)
  await press(tab(root, label))
  assert.equal(tab(root, label).props['aria-selected'], 'true')
}
export const memoryRow = (root, marker) => byClass(root, 'jzt-mem-item').find(node => textOf(node).includes(marker))
export const has = (text, ...pieces) => { for (const piece of pieces) assert.ok(text.includes(piece), `缺少：${piece}\n实际：${text}`) }
export const alerts = root => findAll(root, node => node.props.role === 'alert')
