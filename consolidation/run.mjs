// One consolidation run: the four steps in order, with the archive retention cleanup
// (consolidation/purge.mjs) and the eviction (consolidation/evict.mjs) between steps 2 and 3, each
// committed in its own transaction. Between
// steps, and before each model request, a run that was asked to pause stops: a model step sends
// nothing more but still commits the answers it has received; the request a pause aborted changes nothing.
//
// The two model steps take only items that are new or changed since the model last judged them
// (memories.consolidated_at, set on every candidate a received answer covered, merged or not), send
// one group per auxiliary request (purpose memory-consolidation, no session), such items first, and
// stop sending once the run has used `maxRunTokens`: what was not sent, or did not fit a request,
// stays new for the next run. Every request's usage is accounted as consolidation usage and summed
// on the run. The run ends:
//   paused   a turn started (or the Host is stopping), or the token budget ran out with groups left
//   failed   a request failed or its answer broke the format; those groups are left as they were
//   skipped  the model steps did not run: an automatic run outside the window, no model route, or the
//            day's auxiliary limit was reached
//   done     otherwise
import { database, transaction } from '../store/db.mjs'
import { ARCHIVE_RETENTION_DAYS, REASONS, markConsolidated } from '../store/consolidation.mjs'
import { USAGE_FIELDS, recordUsage, usageParts } from '../store/usage.mjs'
import { readConsolidationWindow, readWorkbenchZone } from '../store/config.mjs'
import { inWindow } from './window.mjs'
import { budgetHooks } from '../auxiliary/budget.mjs'
import { AUX_LIMITS, AuxPostponed, auxRequest, failureCategory } from '../auxiliary/request.mjs'
import { hostZone } from '../extraction/prompt.mjs'
import { dedupe } from './dedupe.mjs'
import { expire } from './expire.mjs'
import { purge } from './purge.mjs'
import { evict } from './evict.mjs'
import { SIMILARITY_DEFAULT, similarGroups, termOverlap } from './similar.mjs'
import { ASSIGN_SYSTEM, FILING, applyAssign, assignRequest, parseAssign } from './assign.mjs'
import { REBUILD, REBUILD_SYSTEM, applyRebuild, dueScopes, noteFiling, parseRebuild, rebuildRequest, resetFilings } from './rebuild.mjs'
import { dropEmptyDomains } from '../store/domains.mjs'
import { STEPS, SYSTEM, parseAnswer, requestInput } from './prompt.mjs'
import { applyAnswer } from './apply.mjs'
import { byCreated, itemRows } from '../store/items.mjs'
import { modelAccess } from './model-access.mjs'
import { referenceHints } from '../store/extraction-references.mjs'

export const PURPOSE = 'memory-consolidation'
// window: the plugin config's window until one is saved (store/config.mjs readConsolidationWindow).
export const RUN_DEFAULTS = Object.freeze({ maxRunTokens: 50000, similarityThreshold: SIMILARITY_DEFAULT,
  archiveRetentionDays: ARCHIVE_RETENTION_DAYS, window: undefined })
const zero = () => Object.fromEntries(USAGE_FIELDS.map(field => [field.key, 0]))
// Lets session events queued meanwhile (a turn starting) reach the run before its next step.
const tick = () => new Promise(done => setImmediate(done))
const unique = list => [...new Set(list)]
const STOP = Symbol('stop')
/** Add one scope's rebuild changes to the run's (null before any). */
const addChanges = (sum, one) => ({ scopes: (sum?.scopes ?? 0) + 1,
  domains: Object.fromEntries(Object.entries(one.domains).map(([key, value]) => [key, (sum?.domains[key] ?? 0) + value])),
  topics: Object.fromEntries(Object.entries(one.topics).map(([key, value]) => [key, (sum?.topics[key] ?? 0) + value])) })

/**
 * @param {{ home: string, runId: number, trigger: string, now: () => Date, paused: () => boolean, signal: AbortSignal, llm?: object,
 *   options?: Partial<typeof RUN_DEFAULTS> & { similarity?: () => (a, b) => number } }} run
 *   `similarity` makes the step 3 measure (default similar.mjs termOverlap); `paused` is read at every safe point.
 *   Only a `manual` run asks the model outside the window.
 * @returns {Promise<{ status: string, counts: object, usage: object, error: string | null }>}
 */
export async function consolidate({ home, runId, trigger, now, paused, signal, llm, options = {} }) {
  const settings = { ...RUN_DEFAULTS, ...options }
  const db = database(home), counts = { ...Object.fromEntries(REASONS.map(reason => [reason, 0])), purged: 0, filed: 0, rebuild: null }, usage = zero()
  const notes = [], failures = []
  let tokens = 0, capped = false, limited = false
  const end = status => ({ status, counts, usage, error: [...unique(notes), ...unique(failures)].join('；') || null })
  const step = fn => transaction(db, () => fn(db, { batchId: runId, at: now() }))

  counts.exact += step(dedupe)
  await tick()
  if (paused()) return end('paused')
  counts.expired += step(expire)
  await tick()
  if (paused()) return end('paused')
  // No model and not bound by the window: deletes the archived items past their retention.
  counts.purged += step((db, at) => purge(db, { ...at, retentionDays: settings.archiveRetentionDays }))
  await tick()
  if (paused()) return end('paused')
  // ADR-0008: unused for 30 days, or past the 256-item cap; no model, not bound by the window.
  const evicted = step(evict)
  counts.unused += evicted.unused; counts.overflow += evicted.overflow
  await tick()
  if (paused()) return end('paused')

  const timeZone = readWorkbenchZone(home) ?? hostZone()
  if (trigger !== 'manual' && !inWindow(readConsolidationWindow(home, settings.window), now(), timeZone)) {
    notes.push('不在整理时段，未执行相似合并、重排领域与主题和归入领域')
    return end('skipped')
  }
  const access = modelAccess(home, { llm, now }), hooks = budgetHooks(home, { now }), route = access.route
  if (!access.canUseModel) {
    notes.push(`${access.reason}，未执行相似合并、重排领域与主题和归入领域`)
    return end('skipped')
  }
  const fresh = row => !row.consolidated_at || row.updated_at > row.consolidated_at
  const candidates = () => itemRows(db).filter(row => row.status === 'active' && !row.pinned).sort(byCreated)
  const budget = AUX_LIMITS.maxInputBytes - Buffer.byteLength(SYSTEM, 'utf8')

  function account(reported) {
    if (!reported) return
    recordUsage(home, { kind: 'consolidation', usage: reported }, now())
    const parts = usageParts(reported)
    for (const field of USAGE_FIELDS) { usage[field.key] += parts[field.key]; tokens += parts[field.key] }
  }

  /**
   * One model step over `groups`; false when the run paused (the answers received before it are committed).
   * `wanted` marks the rows a group is sent for: they go first, so a group too large for one request sends them.
   */
  async function modelStep(name, groups, reason, wanted) {
    const answered = []
    for (const group of groups) {
      if (tokens >= settings.maxRunTokens) { capped = true; break }
      await tick()
      if (paused()) break
      const rows = [...group.filter(wanted), ...group.filter(row => !wanted(row))]
      const { input, taken } = requestInput(name, rows, { now: now(), timeZone, budget,
        references: referenceHints(home, { workspace: rows[0]?.workspace, sessionIds: rows.map(row => row.source), limit: 20 }) })
      if (taken.length < STEPS[name].minFrom) continue
      let result
      try {
        result = await auxRequest(llm, { route, system: SYSTEM, input, purpose: PURPOSE, signal }, { admit: hooks.admit })
      } catch (error) {
        if (error instanceof AuxPostponed) { limited = true; break }
        // Aborted by the pause: its answer, if any came, is not used.
        if (paused()) break
        account(error?.usage)
        failures.push(`${STEPS[name].label}请求失败：${failureCategory(error)}`)
        continue
      }
      account(result.usage)
      try { answered.push({ answer: parseAnswer(result.text, name, taken), rows: taken }) } catch (error) {
        failures.push(`${STEPS[name].label}结果不合格：${failureCategory(error)}`)
      }
    }
    transaction(db, () => {
      for (const { answer, rows } of answered) {
        const applied = applyAnswer(db, answer, { rows, reason, batchId: runId, at: now() })
        counts[reason] += applied.merged
        counts.expired += applied.expired
        markConsolidated(db, rows)
      }
    })
    await tick()
    return !paused()
  }

  // The query-term overlap against `similarityThreshold` (a test may pass its own measure).
  const rows = candidates(), similarity = settings.similarity?.() ?? termOverlap()
  const similar = similarGroups(rows, { fresh, threshold: settings.similarityThreshold, similarity })
  if (!await modelStep('similar', similar, 'similarity', fresh)) return end('paused')
  // A request of the directory steps: its text, null when it failed (noted), STOP on a pause or the day's
  // limit (`limited` set: the run ends on the limit even if a pause came too).
  async function ask(system, input, purpose, label) {
    try {
      const result = await auxRequest(llm, { route, system, input, purpose, signal }, { admit: hooks.admit })
      account(result.usage)
      return result.text
    } catch (error) {
      if (error instanceof AuxPostponed) { limited = true; return STOP }
      if (paused()) return STOP
      account(error?.usage)
      failures.push(`${label}请求失败：${failureCategory(error)}`)
      return null
    }
  }
  // The rule broken, never the answer's text.
  const rejected = (label, error) => failures.push(`${label}结果不合格：${error?.code === 'invalid_answer' ? error.message : failureCategory(error)}`)
  const room = system => AUX_LIMITS.maxInputBytes - Buffer.byteLength(system, 'utf8')
  // Domains left without items (their items archived, forgotten or moved meanwhile) go before the model sees them.
  transaction(db, () => dropEmptyDomains(db))
  // 定期重排: the scopes filed REBUILD_EVERY times since their last rebuild, before this run files more.
  for (const workspace of dueScopes(db)) {
    if (limited) break
    if (tokens >= settings.maxRunTokens) { capped = true; break }
    await tick()
    if (paused()) return end('paused')
    const request = rebuildRequest(db, workspace, { budget: room(REBUILD_SYSTEM) })
    // Too large even by name: noted once, and tried again after the next REBUILD_EVERY filings.
    if (!request) { notes.push(`${workspace ? '工作区' : '账号级'}的领域与主题太多，放不进一次请求，没有重排`); transaction(db, () => resetFilings(db, workspace)); continue }
    const text = await ask(REBUILD_SYSTEM, request.input, REBUILD, '重排领域与主题')
    if (text === STOP) { if (limited) break; return end('paused') }
    if (text === null) continue
    let answer
    try { answer = parseRebuild(text, request) } catch (error) { rejected('重排领域与主题', error); continue }
    counts.rebuild = addChanges(counts.rebuild, transaction(db, () => applyRebuild(db, workspace, answer, request)))
  }
  // 归入领域 (ADR-0006): each scope's inbox, one request per scope, applied as soon as it is answered.
  const scopes = [...new Set(itemRows(db).filter(row => row.status === 'active' && !row.domain).map(row => row.workspace))]
  for (const workspace of scopes) {
    if (capped || limited) break
    if (tokens >= settings.maxRunTokens) { capped = true; break }
    await tick()
    if (paused()) return end('paused')
    const request = assignRequest(db, workspace, { budget: room(ASSIGN_SYSTEM) })
    if (!request) continue
    const text = await ask(ASSIGN_SYSTEM, request.input, FILING, '归入领域')
    if (text === STOP) { if (limited) break; return end('paused') }
    if (text === null) continue
    // The items stay in the inbox; the next run sends them again.
    let answer
    try { answer = parseAssign(text, request) } catch (error) { rejected('归入领域', error); continue }
    counts.filed += transaction(db, () => {
      const filed = applyAssign(db, workspace, answer, request.taken)
      if (filed) noteFiling(db, workspace)
      return filed
    })
  }
  if (failures.length) return end('failed')
  if (limited) { notes.push('已达每日上限，相似合并、重排领域与主题和归入领域没有完成'); return end('skipped') }
  if (capped) { notes.push(`本次整理已用满 ${settings.maxRunTokens} token，余下条目留到下次`); return end('paused') }
  return end('done')
}
