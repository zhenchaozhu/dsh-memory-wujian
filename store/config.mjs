// The account's local memory configuration (本机记忆配置), one JSON value per key in local_config.
// Here: the auxiliary requests' dedicated route (provider and model, both or neither), the daily
// usage limit, the extraction idle time, the workbench time zone last reported, the consolidation
// window, switch and daily time. Platform-issued configuration comes with a later ticket.
//
// Never store credentials here (API keys, tokens, secrets): the values sit in plain JSON in the
// account's memory store. Credentials belong in the Host's credential storage.
import { database, openStore, transaction } from './db.mjs'
import { problem } from './compat.mjs'
import { validTimeZone } from './policy.mjs'

export const DAILY_LIMIT_DEFAULT = 100000
/** How long a session stays idle after its last turn before automatic extraction, when none is saved. */
export const IDLE_MS_DEFAULT = 120000
const MAX_LIMIT = 1e12, MIN_IDLE_MS = 1000, MAX_TIMER = 2 ** 31 - 1

// A value that does not parse counts as unset; the warning names only the key, never the value.
const read = (db, key, fallback) => {
  const row = db.prepare('SELECT value FROM local_config WHERE key = ?').get(key)
  if (!row) return fallback
  try { return JSON.parse(row.value) } catch {
    console.warn(`[dsh-memory-jzt] local_config ${key} is not valid JSON; using the default`)
    return fallback
  }
}
const write = (db, key, value) => db.prepare(`INSERT INTO local_config (key, value) VALUES (?, ?)
  ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run(key, JSON.stringify(value))

/**
 * The account's workbench time zone (IANA name), as the client last reported it with a session
 * memory policy; undefined before any report. The daily limit and the usage days follow it.
 */
export function readWorkbenchZone(home) {
  const zone = read(database(home), 'workbench_time_zone', undefined)
  return validTimeZone(zone) ? zone : undefined
}
/** Record `zone`, an IANA name the caller has already checked. */
export const writeWorkbenchZone = (home, zone) => write(database(home), 'workbench_time_zone', zone)

/** The saved idle time (ms), else `fallback` (the plugin's config); also `fallback` while the store is unavailable. */
export function readIdleMs(home, fallback = IDLE_MS_DEFAULT) {
  const db = openStore(home).db
  return db ? read(db, 'idle_ms', fallback) : fallback
}

/**
 * The account's latest usable session model route `{ provider, model }` (names only, never a
 * credential), the default route of consolidation, which belongs to no session; undefined before any.
 */
export function readLastSessionRoute(home) {
  const route = read(database(home), 'last_session_route', null)
  return typeof route?.provider === 'string' && typeof route?.model === 'string' ? { provider: route.provider, model: route.model } : undefined
}
/** Record a session's route; only its provider and model names are kept. */
export const writeLastSessionRoute = (home, { provider, model }) => write(database(home), 'last_session_route', { provider, model })

/**
 * When automatic consolidation may ask the model, in the workbench's time zone: from `start` to `end`
 * (`HH:MM`, `24:00` allowed; an end before the start runs past midnight; equal times are an empty
 * window) on every day, plus Saturday and Sunday whole when `weekends`. Default: workdays 18:00 to
 * 09:00 and weekends (DeepSeek's off-peak hours).
 */
export const WINDOW_DEFAULT = Object.freeze({ start: '18:00', end: '09:00', weekends: true })
const CLOCK_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$|^24:00$/
export const validWindow = value => !!value && typeof value === 'object' && CLOCK_TIME.test(value.start) && CLOCK_TIME.test(value.end)
  && typeof value.weekends === 'boolean'
/** The saved window, else `fallback` (the plugin's config), else the default. */
export function readConsolidationWindow(home, fallback) {
  const saved = read(database(home), 'consolidation_window', undefined)
  return validWindow(saved) ? saved : validWindow(fallback) ? fallback : WINDOW_DEFAULT
}

/** Check a consolidation window change (`HH:MM` both ends, `weekends` boolean) without writing it; throws a 400 problem. */
export function windowChange(window) {
  if (window === undefined) return () => {}
  if (!validWindow(window)) throw problem('整理时段的开始和结束时间格式应为 HH:mm。')
  const { start, end, weekends } = window
  return db => write(db, 'consolidation_window', { start, end, weekends })
}

/**
 * Automatic consolidation (自动整理: idle, new-item threshold and the daily run; a run by hand is
 * always possible), on by default, and the daily time (每日时间, `HH:mm` in the workbench's zone),
 * 03:00 by default. consolidation/index.mjs reads both at every check, so a change applies without a restart.
 */
export const SCHEDULE_DEFAULT = Object.freeze({ autoConsolidation: true, consolidationTime: '03:00' })
const DAILY_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/
/**
 * The saved switch and daily time. Until a time is saved, `fallback` (`HH:mm`, `24:00` for never: a
 * time the plugin was started with, which tests use to keep the daily run out), else the default.
 */
export function readConsolidationSchedule(home, fallback) {
  const db = database(home), time = read(db, 'consolidation_time', undefined)
  return { autoConsolidation: read(db, 'consolidation_auto', true) !== false,
    consolidationTime: DAILY_TIME.test(time) ? time : CLOCK_TIME.test(fallback) ? fallback : SCHEDULE_DEFAULT.consolidationTime }
}

/** Check a change of the switch, the daily time or both without writing it; throws a 400 problem. */
export function scheduleChange({ autoConsolidation, consolidationTime }) {
  if (autoConsolidation !== undefined && typeof autoConsolidation !== 'boolean') throw problem('自动整理只能是开启或关闭。')
  if (consolidationTime !== undefined && !DAILY_TIME.test(consolidationTime)) throw problem('每日时间格式应为 HH:mm。')
  return db => {
    if (autoConsolidation !== undefined) write(db, 'consolidation_auto', autoConsolidation)
    if (consolidationTime !== undefined) write(db, 'consolidation_time', consolidationTime)
  }
}

/** `{ provider, model, dailyLimit }`; provider and model are null when no dedicated route is set. */
export function readAuxConfig(home) {
  const db = database(home), route = read(db, 'aux_route', null)
  return { provider: route?.provider ?? null, model: route?.model ?? null, dailyLimit: read(db, 'daily_limit', DAILY_LIMIT_DEFAULT) }
}

const blank = value => value === null || value === ''
/** `label` is the field as the settings page names it: the page shows the refusal as returned. */
const name = (value, label) => {
  if (!blank(value) && (typeof value !== 'string' || !value.trim() || value.length > 200)) throw problem(`${label}不能是空白，最长 200 个字符。`)
  return blank(value) ? null : value.trim()
}

/**
 * Check a change without writing it; throws a 400 problem. Provider and model are set or cleared
 * together; an omitted field keeps its value.
 * @returns {(db) => void} the write, for the caller's transaction
 */
export function auxConfigChange(input) {
  if (!input || typeof input !== 'object') throw problem('请求体必须是对象。')
  const { dailyLimit } = input
  if (dailyLimit !== undefined && !(Number.isSafeInteger(dailyLimit) && dailyLimit >= 0 && dailyLimit <= MAX_LIMIT)) {
    throw problem('每日用量上限必须是不小于 0 的整数。')
  }
  const { idleMs } = input
  // Past MAX_TIMER a Node timer fires at once.
  if (idleMs !== undefined && !(Number.isSafeInteger(idleMs) && idleMs >= MIN_IDLE_MS && idleMs <= MAX_TIMER)) {
    throw problem(`空闲时间必须在 ${MIN_IDLE_MS / 1000} 秒到 ${Math.floor(MAX_TIMER / 86400000)} 天之间。`)
  }
  const routed = input.provider !== undefined || input.model !== undefined
  let route
  if (routed) {
    const provider = name(input.provider ?? null, '辅助模型提供方'), model = name(input.model ?? null, '辅助模型名称')
    if ((provider === null) !== (model === null)) throw problem('辅助模型的提供方和名称要同时填写或同时清空。')
    route = provider === null ? null : { provider, model }
  }
  return db => {
    if (dailyLimit !== undefined) write(db, 'daily_limit', dailyLimit)
    if (idleMs !== undefined) write(db, 'idle_ms', idleMs)
    if (routed) route ? write(db, 'aux_route', route) : db.prepare("DELETE FROM local_config WHERE key = 'aux_route'").run()
  }
}

/** Change the dedicated route, the daily limit or both; returns the configuration after. */
export function writeAuxConfig(home, input) {
  const change = auxConfigChange(input), db = database(home)
  transaction(db, () => change(db))
  return readAuxConfig(home)
}
