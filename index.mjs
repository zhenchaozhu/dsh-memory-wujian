import { isAbsolute, join } from 'node:path'
import { apply as preferences } from './vendor/dsh-memory-jzt.mjs'
import { apply as memoryTool } from './tool/memory-tool.mjs'
import { serve } from './api/server.mjs'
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
  const profile = process.env.DSH_PROFILE_DIR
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
  ctx.effect(() => serve(ctx, config.home, { now: clockOf(config), idleMs: config.extraction?.idleMs, consolidation: controller,
    consolidationWindow: config.consolidation?.window, consolidationTime: scheduleFallback(config.consolidation),
    archiveRetentionDays: config.consolidation?.archiveRetentionDays }))
}
