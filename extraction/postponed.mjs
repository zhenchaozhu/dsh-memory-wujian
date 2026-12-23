// Extraction postponed over the daily limit (spec 每日上限: 游标不前进，次日继续). A postponed session
// is marked in its cursor row with the account day (store/extraction.mjs logOverLimit); once that
// day is past it is extracted from its cursor: a session still live here as after its idle wait, a
// closed one (or one from before a Host restart) whole, its events read back from DSH session
// persistence (`sessionPersistence.open(id, 'read')`, then `handle.read()`).
import { openStore } from '../store/db.mjs'
import { dropPostponed, postponedSessions } from '../store/extraction.mjs'
import { usageDay } from '../store/usage.mjs'

/** A stored session as the extraction pass reads one; `route` is the one it had when postponed. */
async function storedSession(sessionPersistence, id, route) {
  const handle = await sessionPersistence.open(id, 'read')
  try {
    const { events } = await handle.read()
    return { id, header: handle.header, inheritedEventCount: handle.inheritedEventCount,
      snapshotEvents: () => events, requestHeader: () => ({ config: route }) }
  } finally { await handle.close() }
}

/**
 * @param {{ ctx: object, home: string, now: () => Date, live: Map, run: (session, whole) => Promise<void>,
 *   active: () => boolean, warn: (message: string) => void, checkMs: number }} deps
 *   `active` is false once the Host is stopping; `run` is the extraction pass.
 * @returns {{ resume: () => Promise<void> | undefined, stop: () => void }} `resume` starts one sweep (one at a
 *   time) and also runs every `checkMs`; `stop` ends the periodic check.
 */
export function postponedExtraction({ ctx, home, now, live, run, active, warn, checkMs }) {
  let sweep
  async function each() {
    for (const { sessionId, route } of postponedSessions(home, usageDay(home, now()))) {
      if (!active()) return
      const session = live.get(sessionId)
      try {
        await run(session ?? await storedSession(ctx.sessionPersistence, sessionId, route), !session)
      } catch (error) {
        // The Host may have stopped while this session was read back: the store is closed then.
        if (!active()) return
        // A session deleted since has nothing left to extract.
        if (error?.name === 'SessionPersistenceNotFoundError') dropPostponed(home, sessionId)
        else warn(`[dsh-memory-jzt] postponed extraction failed for ${sessionId}: ${error?.code ?? error?.name ?? 'error'}`)
      }
    }
  }
  function resume() {
    if (sweep || !active() || !openStore(home).db) return sweep
    sweep = each().catch(error => warn(`[dsh-memory-jzt] postponed extraction failed: ${error?.code ?? 'error'}`))
      .finally(() => { sweep = undefined })
    return sweep
  }
  const timer = setInterval(resume, checkMs)
  timer.unref?.()
  return { resume, stop: () => clearInterval(timer) }
}
