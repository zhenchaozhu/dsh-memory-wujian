// What the settings page shows: the account's switch and mode, and the item list with its
// filters. A search goes through searchMemories, so it matches and ranks as the assistant does.
import { database } from './db.mjs'
import { problem } from './compat.mjs'
import { corePreferences } from './injection.mjs'
import { v2Item } from './memory.mjs'
import { itemRows } from './items.mjs'
import { searchMemories } from './search.mjs'

const TYPES = ['user', 'feedback', 'project', 'reference']
// The "记忆" view; pending and archived items get their own views.
const STATUSES = ['active', 'disabled']
const SEARCH_LIMIT = 1000

export function readSettings(home) {
  const row = database(home).prepare('SELECT enabled, mode FROM settings WHERE id = 1').get()
  return { enabled: !!row.enabled, mode: row.mode }
}

/**
 * Check a change of the switch, the mode or both without writing it; throws a 400 problem. An
 * omitted field keeps its value.
 * @returns {(db) => void} the write, for the caller's transaction
 */
export function settingsChange(home, input) {
  if (!input || typeof input !== 'object') throw problem('请求体必须是对象。')
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw problem('enabled 必须为布尔值。')
  if (input.mode !== undefined && !['auto', 'explicit'].includes(input.mode)) throw problem('mode 必须是 auto 或 explicit。')
  return db => {
    const current = readSettings(home)
    db.prepare('UPDATE settings SET enabled = ?, mode = ?, updated_at = ? WHERE id = 1')
      .run((input.enabled ?? current.enabled) ? 1 : 0, input.mode ?? current.mode, new Date().toISOString())
  }
}

/**
 * Items in page order, or best first for a query `q`. `type` remains a read-only compatibility
 * filter for old clients. New callers filter by `scope` and `status`.
 * `coreIds` are the core preferences every enabled session brings in; `workspaces` are the
 * workspaces any listed item is bound to, whatever the filters, for the scope choices.
 */
export function pageItems(home, { q = '', type = '', scope = '', status = '' } = {}, at = new Date()) {
  if (type && !TYPES.includes(type)) throw problem('type 必须是 user、feedback、project 或 reference。')
  if (status && !STATUSES.includes(status)) throw problem('status 必须是 active 或 disabled。')
  const now = at.getTime()
  const found = q.trim()
    ? searchMemories(home, { query: q, statuses: status ? [status] : STATUSES, allWorkspaces: true, limit: SEARCH_LIMIT, now })
    : itemRows(database(home)).filter(row => STATUSES.includes(row.status)).map(v2Item)
  const items = found.map(item => {
    const expired = item.durability === 'temporary' && Date.parse(item.expiresAt) <= now
    return { ...item, expired, status: expired ? 'disabled' : item.status }
  }).filter(item => (!status || item.status === status) && (!type || item.type === type)
    && (!scope || (scope === 'account' ? item.workspace === null : item.workspace === scope)))
  const workspaces = [...new Set(itemRows(database(home)).filter(row => row.workspace !== null && STATUSES.includes(row.status))
    .map(row => row.workspace))].sort()
  return { items, coreIds: corePreferences(home).map(row => row.id), workspaces }
}
