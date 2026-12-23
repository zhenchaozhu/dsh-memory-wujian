// The plugin on the extraction test host, driven through its internal API the way the settings page
// does: manual consolidation, run records, the archived list and restore; items are read back from the
// item list and the archived list. Items are written with the store's own write entry; timestamps a
// test needs in the past are set on the row (a fixture only).
import assert from 'node:assert/strict'
import { extractionHost, until } from './extraction-host.mjs'
import { createItem } from '../../store/memory.mjs'
import { database } from '../../store/db.mjs'
import { writeAuxConfig } from '../../store/config.mjs'

export const PURPOSE = 'memory-consolidation', FILING = 'memory-filing', REBUILD = 'memory-rebuild'
/** A filing answer that puts every new item of the request in one domain and topic. */
export const fileAll = (call, { slug = 'general', name = '日常约定', topic = '通用约定' } = {}) => JSON.stringify({
  domains: [{ slug, name, keywords: '约定、习惯、偏好' }], merge: [],
  assign: [...textOf(call).split('新记忆：')[1].matchAll(/^\[([^\]]+)\]/gm)].map(match => ({ id: match[1], domain: slug, topic })) })
/** A rebuild answer that keeps the directory as it is: every domain listed, every topic where it was. */
export function keepAll(call) {
  const text = textOf(call), domains = [], topics = []
  for (const block of text.split(/^## 领域 /m).slice(1)) {
    const [, slug, name, listed] = block.match(/^slug=(\S+)｜(.+?)｜关键词：(.*)$/m)
    domains.push({ slug, name, keywords: listed && listed !== '（无）' ? listed : '约定、习惯、偏好' })
    for (const [, ref, topic] of block.matchAll(/^- (T\d+) (.+?)｜/gm)) topics.push({ from: [ref], domain: slug, topic })
  }
  return JSON.stringify({ domains, topics })
}
const textOf = call => call.messages.map(message => message.content.map(block => block.text).join('')).join('\n')

/** The candidate ids a consolidation request lists (`[id] 类型 · 范围 · 内容`). */
export const candidateIds = call => [...textOf(call).matchAll(/^\[([^\]]+)\]/gm)].map(match => match[1])
export const inputOf = textOf
/** A Q-10 answer. */
export const merges = (list, expire) => JSON.stringify({ merges: list, ...(expire ? { expire } : {}) })

/**
 * @param {object} t node:test context
 * @param {{ route?: boolean, consolidation?: object }} options `route: false` leaves the account without a
 *   dedicated route (and no session route is known yet); other options go to extractionHost.
 */
export async function consolidationHost(t, { route = true, consolidation = {}, ...rest } = {}) {
  let host = await extractionHost(t, { consolidation, ...rest })
  if (route) writeAuxConfig(host.home, { provider: 'loop', model: 'aux-model' })
  let script = () => merges([]), filing = fileAll, rebuilding = keepAll
  const answer = options => options.purpose === PURPOSE ? script(options) : options.purpose === FILING ? filing(options)
    : options.purpose === REBUILD ? rebuilding(options) : '{"operations":[]}'
  host.reply(answer)
  const call = (...args) => host.call(...args)
  /** Stop the Host and start another on the same store; requests made so far stay in `calls`. */
  async function restart() {
    const calls = host.calls
    await host.dispose()
    host = await extractionHost(t, { consolidation, ...rest, home: host.home })
    host.calls.unshift(...calls)
    host.reply(answer)
    const { call: _call, reply: _reply, ...fresh } = host
    Object.assign(api, fresh)
  }
  const runs = async () => (await call('/product/memory/consolidation/runs')).data.runs
  /** Start a manual run and wait for its record to leave `running`. */
  async function consolidate() {
    const started = await call('/product/memory/consolidation', 'POST')
    assert.equal(started.status, 202, JSON.stringify(started.data))
    return until(async () => (await runs()).find(run => run.id === started.data.id && run.status !== 'running'), `整理 ${started.data.id} 结束`)
  }
  /** An automatic (non-pinned) item, as extraction writes it. `at`: its created/updated time. */
  function add(content, { type = 'feedback', workspace = null, durability, expiresAt, source = 'session-a', at } = {}) {
    const { item } = createItem(host.home, { content, type, workspace, durability, expiresAt }, { origin: 'auto', source })
    // No interface sets an item's time: a fixture only, for tests that need an order in the past.
    if (at) database(host.home).prepare('UPDATE memories SET created_at = ?, updated_at = ? WHERE id = ?').run(at, at, item.id)
    return item.id
  }
  const pin = (content, { type = 'feedback', workspace = null } = {}) => createItem(host.home, { content, type, workspace }).item.id
  const archived = async () => (await call('/product/memory/archived')).data.items
  /**
   * An item as the settings page sees it: from the list when it is active or disabled, else from the
   * archived list (the item as archived, with status archived); undefined when neither has it.
   */
  async function item(id) {
    const listed = (await call('/product/memory/items')).data.items.find(entry => entry.id === id)
    if (listed) return listed
    const entry = (await archived()).find(row => row.id === id)
    return entry && { ...entry.item, status: 'archived' }
  }
  const api = { ...host, call, reply: fn => host.reply(fn), runs, consolidate, add, pin, item, archived, restart,
    requests: () => host.calls.filter(entry => entry.purpose === PURPOSE),
    answer: fn => { script = fn }, file: fn => { filing = fn }, rebuild: fn => { rebuilding = fn },
    /** Clear the dedicated auxiliary route: consolidation cannot use a model (no session route is known). */
    disableModel: () => writeAuxConfig(host.home, { provider: null, model: null }) }
  return api
}
