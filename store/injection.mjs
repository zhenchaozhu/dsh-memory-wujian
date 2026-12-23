// The core preferences every enabled session's system prompt carries, and the use count reads add
// to (ADR-0006, ADR-0008); read from the store at every assembly. Nothing while the store is
// unavailable or long-term memory is switched off.
import { openStore, transaction } from './db.mjs'
import { itemRows, recordUses } from './items.mjs'

export const CORE_LIMIT = 20
const core = row => row.status === 'active' && !!row.is_core && row.durability === 'permanent' && row.workspace === null

function enabledDb(home) {
  const { db } = openStore(home)
  return db?.prepare('SELECT enabled FROM settings WHERE id = 1').get()?.enabled ? db : null
}

/** Whether the store is open and long-term memory is switched on. */
export const memoryEnabled = home => !!enabledDb(home)

const coreRows = db => itemRows(db).filter(core).sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : 1)).slice(0, CORE_LIMIT)
  .map(({ id, content }) => ({ id, content }))

/** The ids of the core preferences the system prompt carries now (ADR-0008 exempts exactly these). */
export const coreItemIds = db => coreRows(db).map(row => row.id)

/** Permanent account-level identity and collaboration items, at most 20, in page order. */
export function corePreferences(home) {
  const db = enabledDb(home)
  return db ? coreRows(db) : []
}

/** Count one use of each item; the item's version and update time stay, so no edit conflicts with it. */
export function recordUse(home, ids) {
  const db = enabledDb(home)
  if (!db || !ids.length) return
  transaction(db, () => recordUses(db, ids, new Date().toISOString()))
}
