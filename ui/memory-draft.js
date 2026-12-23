// An item as the editor and the 添加记忆 card hold it while the user types, and the write it becomes.
import { endOfDay, localDate } from './format.js'

/** The draft for `item`, or for a new item: account scope and permanent lifetime. */
export function draftOf(item = null) {
  return { content: item?.content ?? '', durability: item?.durability ?? 'permanent',
    day: item?.expiresAt ? localDate(item.expiresAt) : '', scope: item?.workspace ? 'workspace' : 'all', workspace: item?.workspace ?? '' }
}
/** Content, an expiry day when temporary, a path when for one workspace. */
export const draftValid = draft => !!(draft.content.trim() && (draft.durability !== 'temporary' || draft.day) && (draft.scope !== 'workspace' || draft.workspace.trim()))
/**
 * The create or update body for `draft`. `start` is the item being edited: an unchanged expiry day
 * keeps its stored time instead of moving it to the end of the day.
 */
export function draftChange(draft, start = null) {
  const kept = start?.expiresAt && localDate(start.expiresAt) === draft.day ? start.expiresAt : null
  const core = becomesCore(draft)
  return { content: draft.content.trim(), durability: draft.durability,
    expiresAt: draft.durability === 'temporary' ? kept ?? endOfDay(draft.day) : null,
    workspace: draft.scope === 'workspace' ? draft.workspace.trim() : null,
    isCore: start ? !!start.isCore && core : core }
}
/** Whether a new account-level permanent item is a core preference. */
export const becomesCore = draft => draft.durability === 'permanent' && draft.scope === 'all'
