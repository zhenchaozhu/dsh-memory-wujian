import { isAbsolute, join } from 'node:path'
import { apply as preferences } from './vendor/dsh-memory-jzt.mjs'
import { apply as memoryTool } from './tool/memory-tool.mjs'
import { mountMemoryWeb, serve } from './api/server.mjs'
import { closeStore, openStore } from './store/db.mjs'
import { apply as extraction } from './extraction/index.mjs'
import { apply as consolidation, scheduleFallback } from './consolidation/index.mjs'
import { clockOf } from './auxiliary/clock.mjs'
import { retireVectorKey } from './store/vector-retired.mjs'

export { name, readPolicy, storedPolicy, writePolicy } from './vendor/dsh-memory-jzt.mjs'
// Synchronous call for the carrier when it deletes a session for good, with no Host running (store/forget.mjs).
export { forgetSession } from './store/forget.mjs'
export const inject = ['systemPrompt', 'sessions', 'sessionPersistence', 'tools', 'llm']

export function apply(ctx, options = {}) {
  // DeepSeek Harness exposes the launched profile as `profileContext`; the environment
  // variable is only part of the shell-tool environment, and carriers without a profile
  // may still set it. Keep both so every carrier picks the profile it actually runs in.
  const fromContext = ctx.get?.('profileContext')?.dir
  const profile = typeof fromContext === 'string' && isAbsolute(fromContext) ? fromContext : process.env.DSH_PROFILE_DIR
  const home = options.home ?? (profile && isAbsolute(profile) && join(profile, 'dsh-memory-wujian'))
  if (typeof home !== 'string' || !home.trim()) throw new Error('Set config.home or launch DSH with a profile.')
  const config = { ...options, home }
  // Import first-version data before anything is served; a failure leaves memory unavailable.
  const store = openStore(config.home, { retry: true, logger: ctx.logger })
  // ADR-0005: the endpoint key vector retrieval left in the Host's credential store goes; a failure only warns.
  if (store.state === 'done') ctx.effect(() => { retireVectorKey(ctx); return () => {} })
  preferences(ctx, config)
  memoryTool(ctx, config)
  const stopExtraction = extraction(ctx, config)
  const { controller, stop: stopConsolidation } = consolidation(ctx, config)
  ctx.effect(() => () => closeStore(config.home))
  // Disposers run last-first: extraction and consolidation finish before the store closes.
  ctx.effect(() => stopExtraction)
  ctx.effect(() => stopConsolidation)
  const requestOptions = { now: clockOf(config), idleMs: config.extraction?.idleMs, consolidation: controller,
    consolidationWindow: config.consolidation?.window, consolidationTime: scheduleFallback(config.consolidation),
    archiveRetentionDays: config.consolidation?.archiveRetentionDays }
  ctx.effect(() => serve(ctx, config.home, requestOptions))
  // In DeepSeek Harness the settings page is served by the Host's own Web server; other carriers
  // keep using the loopback endpoint above. The fake contexts in tests have no `inject`.
  if (typeof ctx.inject === 'function') mountMemoryWeb(ctx, config.home, requestOptions)
}
