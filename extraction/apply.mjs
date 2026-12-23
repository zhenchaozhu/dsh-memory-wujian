// Writing checked extraction operations through the one write entry (store/memory.mjs). A
// refused write (on the "不要记住" list, a duplicate, a version conflict) leaves
// memory as it was and is not a failed extraction: retrying would be refused the same way.
import { createItem, getItem, listItems, updateItem } from '../store/memory.mjs'
import { isBlocked } from '../store/extraction.mjs'
import { queryTerms } from '../store/memory-index.mjs'

const refused = error => Number.isInteger(error?.status) && error.status < 500

/**
 * The pinned item an added `input` conflicts with: active, pinned, the same semantic scope,
 * sharing a query term with it. The one sharing the most
 * terms wins, then the one placed first; an item with the very same content is left to
 * createItem's duplicate check.
 */
function pinnedConflict(home, input) {
  const terms = new Set(queryTerms(input.content))
  let best = null, most = 0
  for (const item of listItems(home)) {
    if (item.status !== 'active' || !item.pinned || item.scope !== input.scope || item.workspace !== input.workspace || item.isCore !== input.isCore
      || (input.type && item.type !== input.type)) continue
    if (item.content === input.content) return null
    const shared = queryTerms(item.content).filter(term => terms.has(term)).length
    if (shared > most) { best = item; most = shared }
  }
  return best
}

/**
 * @param {string} home account home
 * @param {object[]} operations output of parseOperations
 * @param {{ sessionId: string, workspace: string | null, about: string, warn: Function }} context
 * @returns {number} items added, updated or stored as pending
 */
export function applyOperations(home, operations, { sessionId, workspace, about, warn }) {
  const facts = about ?? ''
  let written = 0
  for (const operation of operations) {
    if (operation.op === 'skip') continue
    // Q-23: a fact already written in "关于我" word for word stays there only, added or updated.
    if (facts.includes(operation.content)) continue
    const scope = operation.scope ?? (operation.projectScoped ? 'workspace' : 'account')
    const isCore = operation.isCore ?? (['user', 'feedback'].includes(operation.type) && operation.durability === 'permanent' && scope === 'account')
    const legacyType = operation.scope === undefined && operation.isCore === undefined ? operation.type : undefined
    const input = { content: operation.content, ...(legacyType ? { type: legacyType } : {}), durability: operation.durability,
      scope, isCore,
      expiresAt: operation.expiresAt ?? null, workspace: operation.projectScoped ? workspace : null }
    try {
      if (operation.op === 'add') {
        // Contradicting what the user wrote or edited: the new content waits for the user's decision.
        const pendingOf = pinnedConflict(home, input)?.id ?? null
        if (createItem(home, input, { origin: 'auto', source: sessionId, pendingOf }).created) written++
        continue
      }
      const target = getItem(home, operation.targetId)
      if (!target || !['active', 'disabled'].includes(target.status) || (target.workspace && target.workspace !== workspace)) continue
      if (isBlocked(home, operation.content)) continue
      if (target.pinned) {
        if (createItem(home, input, { origin: 'auto', source: sessionId, pendingOf: target.id }).created) written++
      } else {
        updateItem(home, target.id, { ...input, version: target.version }, { byUser: false })
        written++
      }
    } catch (error) {
      if (!refused(error)) throw error
      warn(`[dsh-memory-jzt] extraction write refused: ${error.message}`)
    }
  }
  return written
}
