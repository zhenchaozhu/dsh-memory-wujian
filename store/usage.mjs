// Auxiliary request usage (自动提取, 记忆整理): one row per request that a provider reported usage
// for, in the four parts the settings page shows. Days and months are the calendar of the account's
// workbench time zone (Q-22: the zone the client last reported), else the Host's.
import { database } from './db.mjs'
import { readWorkbenchZone } from './config.mjs'

const count = value => Number.isFinite(value) && value > 0 ? Math.round(value) : 0
// reasoningTokens is already inside outputTokens.
const reasoningOf = usage => Math.min(count(usage.reasoningTokens), count(usage.outputTokens))

/**
 * The four disjoint parts, each with its aux_usage column and how it comes from a DSH TokenUsage:
 * inputTokens is uncached input; a cache write is billed input that did not hit the cache; completion
 * is the output besides reasoning, so the four parts add up to input plus output. Everything that
 * writes, reads or sums the parts follows this list (the aux_usage DDL in store/db.mjs names the same columns).
 */
export const USAGE_FIELDS = Object.freeze([
  { key: 'promptTokensNoCache', column: 'prompt_tokens_no_cache', of: usage => count(usage.inputTokens) + count(usage.cacheWriteTokens) },
  { key: 'promptTokensCached', column: 'prompt_tokens_cached', of: usage => count(usage.cacheReadTokens) },
  { key: 'completionTokens', column: 'completion_tokens', of: usage => count(usage.outputTokens) - reasoningOf(usage) },
  { key: 'reasoningTokens', column: 'reasoning_tokens', of: reasoningOf },
].map(Object.freeze))

const partsBy = value => Object.fromEntries(USAGE_FIELDS.map(field => [field.key, value(field)]))

/** DSH TokenUsage to the four parts. */
export const usageParts = (usage = {}) => partsBy(field => field.of(usage ?? {}))

const pad = n => String(n).padStart(2, '0')
/** `YYYY-MM-DD` of `date` in `timeZone` (an IANA name; the Host's zone when omitted). */
export function localDay(date = new Date(), timeZone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(date).map(part => [part.type, part.value]))
  return `${parts.year}-${parts.month}-${parts.day}`
}

/** The account's day of `date`: in its workbench time zone, else the Host's. */
export const usageDay = (home, date = new Date()) => localDay(date, readWorkbenchZone(home))

const COLUMN_LIST = USAGE_FIELDS.map(field => field.column).join(', ')

/**
 * Record one auxiliary request's usage; returns the row id, which the caller's own log (the
 * extraction log, a consolidation run) keeps to show the request's usage.
 * @param {{ kind: 'extraction' | 'consolidation', sessionId?: string, usage?: object }} entry usage is a DSH TokenUsage
 */
export function recordUsage(home, { kind, sessionId, usage }, at = new Date()) {
  const parts = usageParts(usage)
  return Number(database(home).prepare(`INSERT INTO aux_usage (at, day, kind, session_id, ${COLUMN_LIST})
    VALUES (?, ?, ?, ?, ${USAGE_FIELDS.map(() => '?').join(', ')})`)
    .run(at.toISOString(), usageDay(home, at), kind, sessionId ?? null, ...USAGE_FIELDS.map(field => parts[field.key])).lastInsertRowid)
}

/** The column list that reads one aux_usage row (aliased `u`) as the four parts. */
export const USAGE_COLUMNS = USAGE_FIELDS.map(field => `u.${field.column} AS ${field.key}`).join(', ')

/** The four parts of a row read with USAGE_COLUMNS, or null for a request without recorded usage. */
export const usageOf = row => row[USAGE_FIELDS[0].key] === null ? null : partsBy(field => row[field.key])

/** A row read with USAGE_COLUMNS among its own columns, as those columns plus `usage` (usageOf). */
export function withUsage(row) {
  const rest = { ...row }
  for (const field of USAGE_FIELDS) delete rest[field.key]
  return { ...rest, usage: usageOf(row) }
}

function sum(home, where, value) {
  const row = database(home).prepare(`SELECT ${USAGE_FIELDS.map(field => `COALESCE(SUM(${field.column}), 0) AS ${field.key}`).join(', ')}
    FROM aux_usage u WHERE ${where}`).get(value)
  const parts = usageOf(row)
  return { ...parts, total: USAGE_FIELDS.reduce((total, field) => total + parts[field.key], 0) }
}

/** The account's auxiliary usage on its day of `now` (usageDay): the four parts and their total. */
export const getTodayUsage = (home, now = new Date()) => sum(home, 'day = ?', usageDay(home, now))

/** The auxiliary usage of calendar month `month` (1-12) of `year`, in the account's days. */
export const getMonthUsage = (home, year, month) => sum(home, 'day LIKE ?', `${year}-${pad(month)}-%`)

/** `{ today, month }`: the account's usage on its day of `now` and in that day's month. */
export function usageView(home, now = new Date()) {
  const [year, month] = usageDay(home, now).split('-').map(Number)
  return { today: getTodayUsage(home, now), month: getMonthUsage(home, year, month) }
}
