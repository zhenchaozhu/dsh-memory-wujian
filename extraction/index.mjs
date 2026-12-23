// Automatic extraction (自动记住): after a session's last turn ends and it stays idle, when it is
// closed or archived, and before the Host stops, the content after the session's cursor goes out
// as one auxiliary request; the operations that come back are written as auto items. What the daily
// limit postponed is taken up on a later day (extraction/postponed.mjs).
// The cursor (next event seq, failed attempts) lives in the store, so a replayed event or a
// Host restart never extracts the same content twice.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { openStore } from '../store/db.mjs'
import { advanceCursor, autoExtraction, logOverLimit, readCursor, settleSegment } from '../store/extraction.mjs'
import { budgetHooks } from '../auxiliary/budget.mjs'
import { clockOf } from '../auxiliary/clock.mjs'
import { IDLE_MS_DEFAULT, readIdleMs } from '../store/config.mjs'
import { readPolicy, sessionWorkspace } from '../store/policy.mjs'
import { searchMemories } from '../store/search.mjs'
import { AUX_LIMITS, AuxPostponed, auxRequest, failureCategory } from '../auxiliary/request.mjs'
import { newContent, unattended, userChars } from './conversation.mjs'
import { SYSTEM, contextText, conversationText, hostZone, parseExtraction } from './prompt.mjs'
import { applyOperations } from './apply.mjs'
import { postponedExtraction } from './postponed.mjs'
import { usageDay } from '../store/usage.mjs'
import { referenceHints, saveReferenceHints } from '../store/extraction-references.mjs'

// stopMs: the one time limit of the extraction round a Host stop runs, shared by all its segments.
// checkMs: how often to look for extractions postponed on an earlier day.
export const EXTRACTION_DEFAULTS = Object.freeze({ idleMs: IDLE_MS_DEFAULT, minUserChars: 30, staleMs: 30 * 60000, maxAttempts: 3,
  stopMs: AUX_LIMITS.timeoutMs, checkMs: 3600000 })
export const PURPOSE = 'memory-extraction'
const RELATED = 20

/** The Host-generated "关于我" document (`<home>/USER.md`), read only; empty when absent. */
export function readAbout(home) {
  try { return readFileSync(join(home, 'USER.md'), 'utf8') } catch { return '' }
}

/**
 * Starts listening; returns `stop`, which the caller runs as an effect disposer before the store closes.
 * @param {object} ctx plugin context with `llm`
 * @param {{ home: string, extraction?: Partial<typeof EXTRACTION_DEFAULTS> }} config
 *   Requests follow the account's dedicated route and daily limit (auxiliary/budget.mjs).
 */
export function apply(ctx, config) {
  const home = config.home, options = { ...EXTRACTION_DEFAULTS, ...config.extraction }, now = clockOf(config)
  const warn = message => ctx.logger?.warn?.(message)
  const live = new Map(), timers = new Map(), running = new Map()
  // `lifecycle` aborts the requests out when the Host starts stopping; once `closed` (the
  // store is about to close) no path touches the store again, so nothing reopens it.
  const lifecycle = new AbortController()
  let stopping = false, closed = false

  const cancel = id => { clearTimeout(timers.get(id)); timers.delete(id) }
  function arm(session) {
    cancel(session.id)
    if (stopping) return
    // The idle time saved in the plugin, read afresh for every timer; `options.idleMs` until one is saved.
    const timer = setTimeout(() => { timers.delete(session.id); if (!stopping) run(session, false) }, readIdleMs(home, options.idleMs))
    timer.unref?.()
    timers.set(session.id, timer)
  }

  /** One pass for `session`; never two at once (a closing pass waits for the idle one, then looks again). */
  function run(session, whole, signal = lifecycle.signal) {
    const current = running.get(session.id)?.pass
    if (current) return whole ? current.then(() => run(session, true, signal)) : current
    const pass = Promise.resolve().then(() => extract(session, whole, signal))
      // Only the code: a search or store error message can quote the user's own words.
      .catch(error => warn(`[dsh-memory-jzt] extraction failed for ${session.id}: ${error?.code ?? 'error'}`))
      .finally(() => running.delete(session.id))
    running.set(session.id, { session, pass })
    return pass
  }
  // Looked for at start, after each accounted request, and every `checkMs`.
  const postponed = postponedExtraction({ ctx, home, now, live, run: (session, whole) => run(session, whole),
    active: () => !stopping && !closed, warn, checkMs: options.checkMs })
  Promise.resolve().then(postponed.resume)

  /** @returns {Promise<void>} after at most one request (`whole`: one per remaining segment). */
  async function extract(session, whole, signal) {
    if (closed || signal.aborted || !openStore(home).db) return
    const events = session.snapshotEvents()
    if (unattended(session)) return
    const policy = readPolicy(home, session.id)
    const cursor = readCursor(home, session.id)
    // A fork's leading events were the parent's (DSH 0.2.2 Session.inheritedEventCount); the parent extracts them.
    const inherited = session.inheritedEventCount ?? session.header?.inheritedEventCount ?? 0
    const start = Math.max(cursor.nextSeq, policy.fromSeq ?? 0, Number.isSafeInteger(inherited) ? inherited : 0)
    if (!policy.enabled || !autoExtraction(home)) {
      // Content from while extraction was off is never extracted later.
      if (events.length > cursor.nextSeq) advanceCursor(home, session.id, events.length)
      return
    }
    const { messages, end } = newContent(events, start, whole)
    if (!messages.some(message => message.role === 'user')) {
      if (end > cursor.nextSeq) advanceCursor(home, session.id, end)
      return
    }
    const earliest = messages.find(message => message.role === 'user').time
    if (!whole && userChars(messages) < options.minUserChars && now().getTime() - earliest <= options.staleMs) return
    // The route is resolved once, here: a configured dedicated route replaces the session's latest one.
    const hooks = budgetHooks(home, { now }), route = hooks.route(session.requestHeader?.()?.config)
    if (!route?.provider || !route?.model) return warn(`[dsh-memory-jzt] extraction skipped for ${session.id}: no model route yet`)
    const workspace = sessionWorkspace(policy, session, home)
    const timeZone = policy.timeZone ?? hostZone()
    const outcome = await request(session, { messages, end, start, route, admit: hooks.admit, workspace, timeZone, signal })
    // Closing: every remaining segment now. Idle: the next segment or the retry waits for the next idle.
    if (outcome === 'more' && whole) return extract(session, whole, signal)
    if ((outcome === 'more' || outcome === 'failed') && !whole) arm(session)
  }

  /**
   * One segment from `start`; 'done', 'failed' (retry later), 'skipped', 'more' (a split left the rest),
   * 'postponed', or 'aborted' (the Host is stopping: nothing is recorded and the cursor stays).
   */
  async function request(session, { messages, end, start, route, admit, workspace, timeZone, signal }) {
    const about = readAbout(home)
    const query = messages.filter(message => message.role === 'user').map(message => message.text).join('\n')
    if (signal.aborted || closed) return 'aborted'
    // The same search as the settings page.
    const context = contextText({ about, memories: searchMemories(home, { query, workspace, limit: RELATED }),
      referenceHints: referenceHints(home, { workspace, limit: RELATED }), timeZone })
    const budget = AUX_LIMITS.maxInputBytes - Buffer.byteLength(SYSTEM + context + '\n\n', 'utf8')
    const { text, rest } = conversationText(messages, budget, timeZone)
    const toSeq = rest.length ? rest[0].seq : end
    const entry = { sessionId: session.id, fromSeq: start, toSeq, route }
    let result
    try {
      result = await auxRequest(ctx.llm, { route, system: SYSTEM, input: `${context}\n\n${text}`, sessionId: session.id, purpose: PURPOSE, signal },
        { admit })
      if (signal.aborted || closed) return 'aborted'
      Object.assign(entry, { usage: result.usage, route: result.route, inputBytes: result.inputBytes })
      const extraction = parseExtraction(result.text)
      entry.references = saveReferenceHints(home, session.id, workspace, extraction.references, now())
      entry.operations = applyOperations(home, extraction.operations, { sessionId: session.id, workspace, about, warn })
      entry.ok = true
    } catch (error) {
      if (error instanceof AuxPostponed) {
        // Over the daily limit: nothing was sent and the cursor stays, so the next day picks this content up.
        // The session is not re-armed; its next turn end or closing tries again, and a later day picks it up.
        if (!signal.aborted && !closed) logOverLimit(home, entry, usageDay(home, now()))
        warn(`[dsh-memory-jzt] extraction postponed for ${session.id}: over the daily auxiliary usage limit`)
        return 'postponed'
      }
      if (signal.aborted || closed) return 'aborted'
      // A failure the provider still billed (its usage came before the error) counts like an answer.
      if (error?.usage) entry.usage = error.usage
      entry.error = failureCategory(error)
      warn(`[dsh-memory-jzt] extraction request failed for ${session.id}: ${entry.error}`)
    }
    const status = settleSegment(home, { ...entry, at: now() }, options.maxAttempts)
    postponed.resume()
    if (status === 'skipped') warn(`[dsh-memory-jzt] extraction skipped seq ${start}-${toSeq} of ${session.id} after ${options.maxAttempts} failures`)
    if (status === 'failed') return 'failed'
    return rest.length ? 'more' : status
  }

  ctx.on('session/event', (session, event) => {
    live.set(session.id, session)
    if (event.type === 'turn/start') cancel(session.id)
    else if (event.type === 'turn/end') arm(session)
  }, { global: true })
  const closing = session => { if (!session || stopping) return; cancel(session.id); live.delete(session.id); return run(session, true) }
  ctx.on('session/disposed', session => closing(session), { global: true })
  // Archiving does not wait for the request; a Host stop does.
  ctx.on('workspace/session-archived', ({ sessionId } = {}) => { closing(live.get(sessionId)) })
  /**
   * Host stopping; the caller closes the store after. No idle or closing request starts from here
   * and those out are aborted; then one round extracts what each session has left, every segment
   * under one time limit (`stopMs`, counted from the stop). Past it the rest is aborted, its cursor
   * stays, and stop returns even if a request ignores the abort.
   */
  return async function stop() {
    stopping = true
    postponed.stop()
    for (const id of [...timers.keys()]) cancel(id)
    const sessions = new Map([...live, ...[...running.values()].map(({ session }) => [session.id, session])])
    lifecycle.abort()
    const round = new AbortController(), limit = setTimeout(() => round.abort(), options.stopMs)
    const expired = new Promise(done => round.signal.addEventListener('abort', done, { once: true }))
    try {
      const all = (async () => {
        await Promise.all([...running.values()].map(({ pass }) => pass))
        await Promise.all([...sessions.values()].map(session => run(session, true, round.signal)))
      })()
      await Promise.race([all, expired])
    } finally {
      clearTimeout(limit)
      round.abort()
      closed = true
    }
  }
}
