// Memory consolidation (记忆整理) in the background: one run at a time for the account, started
//   - by hand from the settings page (manual), whatever else is going on;
//   - when no session has a turn in progress for `idleMs` (idle), counted from the plugin's start and
//     from every turn end that leaves no turn in progress;
//   - when `newItems` items were written since the latest run started (threshold);
//   - daily at the time saved on the settings page (每日时间, default 03:00) in the workbench's time
//     zone, else the Host's (schedule); a day whose time passed with no scheduled run since (the Host
//     was off, a turn was in progress, or the time was just moved later) gets it later that day.
// The automatic ones wait while any turn is in progress and start only while 自动整理 is on; threshold
// and schedule are looked at every `checkMs`. The switch and the time are read at every check and
// every automatic start, so a change applies without a restart. A turn starting pauses a run at its next safe point (DSH session event turn/start) and
// aborts its request out; a paused run is not resumed, the next run takes up what it left.
// Each model step (agent/pre-step) and each turn end records the session's route: consolidation
// belongs to no session and uses the account's latest one when no dedicated route is configured.
// Each run leaves a record (store/consolidation.mjs); its steps are consolidation/run.mjs.
import { openStore } from '../store/db.mjs'
import { failUnfinished, finishRun, lastStarted, newItemsSince, startRun } from '../store/consolidation.mjs'
import { readConsolidationSchedule, readLastSessionRoute, readWorkbenchZone, writeLastSessionRoute } from '../store/config.mjs'
import { problem } from '../store/compat.mjs'
import { clockOf } from '../auxiliary/clock.mjs'
import { AUX_LIMITS } from '../auxiliary/request.mjs'
import { hostZone } from '../extraction/prompt.mjs'
import { consolidate } from './run.mjs'
import { previewRun } from './preview.mjs'
import { minutesOf, zonedTime } from './window.mjs'

export const CONSOLIDATION_DEFAULTS = Object.freeze({ idleMs: 600000, newItems: 30, checkMs: 60000 })

/**
 * The daily time `config.consolidation.scheduleHour` (0 to 24; 24 never comes) stands for, as `HH:00`:
 * used only until a time is saved on the settings page (store/config.mjs readConsolidationSchedule).
 */
export function scheduleFallback(consolidation) {
  const hour = consolidation?.scheduleHour
  return Number.isInteger(hour) && hour >= 0 && hour <= 24 ? `${String(hour).padStart(2, '0')}:00` : undefined
}

/**
 * Starts the consolidation of `config.home`; `config.consolidation` overrides CONSOLIDATION_DEFAULTS
 * and consolidation/run.mjs RUN_DEFAULTS, and its `scheduleHour` is the daily time until one is saved.
 * @returns {{ controller: { start: (trigger: string) => { id: number }, preview: () => object }, stop: () => Promise<void> }}
 *   `preview` works out the next run's steps 1 and 2 without writing (consolidation/preview.mjs);
 *   `stop` (before the store closes) pauses a run in progress and waits for its record.
 */
export function apply(ctx, config) {
  const home = config.home, options = { ...CONSOLIDATION_DEFAULTS, ...config.consolidation }, now = clockOf(config)
  const fallback = scheduleFallback(config.consolidation)
  const warn = message => ctx.logger?.warn?.(message)
  let current, stopping = false, closed = false, idle
  if (openStore(home).db) failUnfinished(home, now())

  /** Start a run; 409 while one is running. */
  function start(trigger) {
    if (stopping || closed) throw problem('记忆插件正在停止。', 503)
    if (current) throw problem('已有整理在运行。', 409)
    const id = startRun(home, { trigger, at: now() })
    const run = { id, paused: false, abort: new AbortController() }
    current = run
    run.done = consolidate({ home, runId: id, trigger, now, paused: () => run.paused || closed, signal: run.abort.signal, llm: ctx.llm,
      options: config.consolidation })
      .catch(error => {
        warn(`[dsh-memory-jzt] consolidation ${id} failed: ${error?.code ?? 'error'}`)
        return { status: 'failed', counts: {}, usage: {}, error: '整理出错，详情见 Host 日志' }
      })
      .then(result => { if (!closed) finishRun(home, id, { ...result, at: now() }) })
      .catch(error => warn(`[dsh-memory-jzt] consolidation ${id} not recorded: ${error?.code ?? 'error'}`))
      .finally(() => { if (current === run) current = undefined })
    return { id }
  }

  /** The next run's preview at the plugin's "now"; 409 while a run is going, since its result would change it. */
  function preview() {
    if (stopping || closed) throw problem('记忆插件正在停止。', 503)
    if (current) throw problem('已有整理在运行，结束后再预览。', 409)
    return previewRun(home, now())
  }

  /** An automatic start: only while 自动整理 is on, with no turn in progress, no run, and the store open. */
  function auto(trigger) {
    if (stopping || closed || current || turns.size || !openStore(home).db) return false
    try {
      if (!readConsolidationSchedule(home, fallback).autoConsolidation) return false
      start(trigger)
      return true
    } catch (error) {
      warn(`[dsh-memory-jzt] consolidation not started: ${error?.code ?? error?.status ?? 'error'}`)
      return false
    }
  }

  /** A turn started: the run stops at its next safe point and the request out is aborted. */
  function pause() {
    if (!current || current.paused) return
    current.paused = true
    current.abort.abort()
  }

  function armIdle() {
    clearTimeout(idle)
    if (stopping || turns.size) return
    idle = setTimeout(() => auto('idle'), options.idleMs)
    idle.unref?.()
  }

  // Sessions with a turn in progress (DSH session events turn/start … turn/end).
  const turns = new Set()
  // The session's route as its request header holds it. DSH has no header before a session's first
  // request, so a first turn of one step is only seen at its end.
  function remember(session) {
    const route = session?.requestHeader?.()?.config
    try {
      if (!closed && typeof route?.provider === 'string' && typeof route?.model === 'string' && openStore(home).db) {
        const known = readLastSessionRoute(home)
        if (known?.provider !== route.provider || known?.model !== route.model) writeLastSessionRoute(home, route)
      }
    } catch (error) { warn(`[dsh-memory-jzt] session route not recorded: ${error?.code ?? 'error'}`) }
  }

  ctx.on('session/event', (session, event) => {
    if (event?.type === 'turn/start') { turns.add(session.id); clearTimeout(idle); pause() }
    else if (event?.type === 'turn/end') {
      remember(session)
      if (turns.delete(session.id) && !turns.size) armIdle()
    }
  }, { global: true })
  ctx.on('session/disposed', session => { if (session && turns.delete(session.id) && !turns.size) armIdle() }, { global: true })
  ctx.on('agent/pre-step', async ({ agent } = {}, next) => { remember(agent?.session); return next() })

  function check() {
    if (stopping || closed || !openStore(home).db) return
    try {
      const { autoConsolidation, consolidationTime } = readConsolidationSchedule(home, fallback)
      if (!autoConsolidation) return
      const zone = readWorkbenchZone(home) ?? hostZone(), { day, minutes } = zonedTime(now(), zone), at = minutesOf(consolidationTime)
      // Today's scheduled run is due from its time on until one has started today at or after that
      // time (in the same zone): moving the time later the same day gets the new time its run.
      const last = lastStarted(home, 'schedule'), ran = last !== undefined && zonedTime(new Date(last), zone)
      if (minutes >= at && !(ran && ran.day === day && ran.minutes >= at) && auto('schedule')) return
      if (newItemsSince(home) >= options.newItems) auto('threshold')
    } catch (error) { warn(`[dsh-memory-jzt] consolidation check failed: ${error?.code ?? 'error'}`) }
  }
  const poll = setInterval(check, options.checkMs)
  poll.unref?.()
  armIdle()

  async function stop() {
    stopping = true
    clearInterval(poll)
    clearTimeout(idle)
    if (current) {
      pause()
      // A request that ignores the abort is not waited for past the auxiliary deadline; its run stays
      // recorded as running and the next start records it as failed.
      let limit
      await Promise.race([current.done, new Promise(done => { limit = setTimeout(done, AUX_LIMITS.timeoutMs) })])
      clearTimeout(limit)
    }
    closed = true
  }
  return { controller: { start, preview }, stop }
}
