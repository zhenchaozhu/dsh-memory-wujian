// Long-term memory on the internal API, as the settings page uses it: the switch and mode
// (/settings), the list with search and filters and one-item writes against each item's own
// version (/items), import and export. Chat "记住/忘记" goes through the memory tool.
import { problem } from '../store/compat.mjs'
import { pageItems, readSettings, settingsChange } from '../store/list.mjs'
import { createItem, deleteItem, updateItem } from '../store/memory.mjs'
import { CAP, overCap } from '../consolidation/evict.mjs'
import { exportItems, importItems } from '../store/transfer.mjs'
import { auxConfigChange, readAuxConfig, readConsolidationSchedule, readConsolidationWindow, readIdleMs, scheduleChange, windowChange } from '../store/config.mjs'
import { usageView } from '../store/usage.mjs'
import { database, transaction } from '../store/db.mjs'
import { consolidationRequest } from './consolidation-routes.mjs'
import { pendingRequest } from './pending-routes.mjs'
import { modelCatalog } from './model-catalog.mjs'
import { memoryContext } from '../vendor/dsh-memory-jzt.mjs'
import { INBOX } from '../store/domain-files.mjs'

import { itemPathId } from './item-path-id.mjs'
// 500 items of up to 5000 characters, three bytes each.
const IMPORT_BYTES = 8 * 1024 * 1024
const only = (method, allowed) => { if (method !== allowed) throw problem(`仅支持 ${allowed}。`, 405) }

/**
 * The switch and mode, the auxiliary requests' dedicated route and daily limit, the extraction idle time
 * (`idleMs`: the plugin config's until one is saved), today's and this month's auxiliary usage, the
 * consolidation window (the plugin config's until one is saved), automatic consolidation's switch
 * (`autoConsolidation`) and daily time (`consolidationTime`, the plugin config's until one is saved).
 */
function settingsView(home, { now, idleMs, consolidationWindow, consolidationTime }) {
  return { ...readSettings(home), ...readAuxConfig(home), idleMs: readIdleMs(home, idleMs), usage: usageView(home, now()),
    consolidationWindow: readConsolidationWindow(home, consolidationWindow), ...readConsolidationSchedule(home, consolidationTime) }
}

// What a settings change may carry; anything else (the retired `vector` among them, ADR-0005) is refused.
const SETTINGS_FIELDS = ['enabled', 'mode', 'provider', 'model', 'dailyLimit', 'idleMs', 'consolidationWindow', 'autoConsolidation', 'consolidationTime']
function knownFields(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw problem('请求体必须是对象。')
  const unknown = Object.keys(input).find(key => !SETTINGS_FIELDS.includes(key))
  if (unknown) throw problem(`设置里没有 ${unknown}。`)
  return input
}

/**
 * `GET /items` also answers the account's cap (ADR-0008), whatever the search and filters: `itemCap`
 * and `capReached`, true while more active items than the cap are counted (the next consolidation
 * archives the least used of them).
 */
async function items(home, rest, request, url, body, now) {
  const method = request.method
  if (rest.length === 1) {
    if (method === 'GET') {
      const query = Object.fromEntries(['q', 'type', 'scope', 'status'].map(key => [key, url.searchParams.get(key) ?? '']))
      const at = now()
      return { data: { ...pageItems(home, query, at), itemCap: CAP, capReached: overCap(database(home), at) } }
    }
    only(method, 'POST')
    const { item, created } = createItem(home, await body(request))
    return { status: created ? 201 : 200, data: { item } }
  }
  const id = itemPathId(rest[1])
  if (!id) throw problem('记忆不存在。', 404)
  if (method === 'PATCH') return { data: { item: updateItem(home, id, await body(request)) } }
  only(method, 'DELETE')
  // Deleting on the page is a forget: the content joins the "不要记住" list.
  const version = url.searchParams.get('version')
  deleteItem(home, id, /^\d+$/.test(version ?? '') ? Number(version) : undefined, { block: true })
  return { data: { deleted: id } }
}

function previewDomains(shown, core) {
  const direct = new Set(core.map(item => item.id))
  const domains = []
  const others = new Map()
  for (const { domain, folded } of shown) {
    const scope = domain.logical.split('/')[0]
    const count = domain.entries.filter(item => !direct.has(item.id)).length
    if (!count) continue
    if (folded) others.set(scope, (others.get(scope) ?? 0) + count)
    else domains.push({ scope, name: domain.file === INBOX ? '新记忆' : domain.domain, count })
  }
  for (const [scope, count] of others) domains.push({ scope, name: '其他领域', count })
  return domains
}

function preview(home, url) {
  const workspace = url.searchParams.get('workspace') || null
  if (!readSettings(home).enabled) return { enabled: false, reason: '长期记忆已关闭，对话不会带入任何记忆。', core: [], domains: [], text: '' }
  const { core, shown, text } = memoryContext(home, workspace)
  return { enabled: true, core, domains: previewDomains(shown, core), text }
}

/**
 * @param {string[]} rest path segments after /product/memory
 * @param {{ now?: () => Date, idleMs?: number, consolidation?: object, consolidationWindow?: object, consolidationTime?: string,
 *   llm?: object, logger?: object }} options
 *   the plugin's clock (auxiliary/clock.mjs), configured idle time, consolidation window and daily time, the running consolidation
 *   (consolidation/index.mjs), for a run started by hand, and the injected
 *   llm service and logger, for the models the settings page offers
 */
export async function memoryRequest(home, rest, request, url, body, { now = () => new Date(), idleMs, consolidation, consolidationWindow, consolidationTime,
  archiveRetentionDays, llm, logger }) {
  const [head] = rest, method = request.method
  if (head === 'items' && rest.length <= 2) return items(home, rest, request, url, body, now)
  if (head === 'pending') return pendingRequest(home, rest, request, body)
  const consolidated = await consolidationRequest(home, rest, method, { consolidation, archiveRetentionDays })
  if (consolidated) return consolidated
  if (rest.length !== 1) throw problem('接口不存在。', 404)
  if (head === 'settings') {
    if (method !== 'GET') {
      only(method, 'PUT')
      // Every part is checked before any is written, so a refused change writes nothing; the parts are committed in one transaction.
      const input = knownFields(await body(request)), change = auxConfigChange(input), settings = settingsChange(home, input)
      const window = windowChange(input.consolidationWindow), schedule = scheduleChange(input)
      const db = database(home)
      transaction(db, () => { settings(db); change(db); window(db); schedule(db) })
    }
    const view = settingsView(home, { now, idleMs, consolidationWindow, consolidationTime })
    // The page asks for the models it can offer only when it opens 高级设置 (api/model-catalog.mjs).
    if (method === 'GET' && url.searchParams.get('models') === '1') view.models = await modelCatalog(llm, { logger })
    return { data: view }
  }
  if (head === 'preview') { only(method, 'GET'); return { data: preview(home, url) } }
  if (head === 'import') { only(method, 'POST'); return { data: importItems(home, await body(request, IMPORT_BYTES)) } }
  if (head === 'export') { only(method, 'GET'); return { data: exportItems(home) } }
  throw problem('接口不存在。', 404)
}
