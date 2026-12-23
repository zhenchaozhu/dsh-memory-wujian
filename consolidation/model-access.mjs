// Whether memory consolidation can ask the model now: the route it would use (the dedicated route,
// else the account's latest session route) and today's auxiliary usage against the daily limit.
// A run (consolidation/run.mjs) and the plugin's status description (api/server.mjs) both decide it
// here. The consolidation window does not enter: a run started by hand asks the model at any time.
import { budgetHooks, overDailyLimit } from '../auxiliary/budget.mjs'
import { readLastSessionRoute } from '../store/config.mjs'

export const NO_ROUTE = '没有可用的模型路由'
export const OVER_LIMIT = '已达每日上限'

/**
 * @param {{ llm?: object, now?: () => Date }} options the injected llm service and the plugin's clock
 * @returns {{ canUseModel: boolean, reason?: string, route?: { provider: string, model: string } }}
 *   `route` whenever one is known, `reason` when the model cannot be used
 */
export function modelAccess(home, { llm, now = () => new Date() } = {}) {
  const route = budgetHooks(home, { now }).route(readLastSessionRoute(home))
  if (!llm?.prepareCall || !route?.provider || !route?.model) return { canUseModel: false, reason: NO_ROUTE }
  if (overDailyLimit(home, now())) return { canUseModel: false, reason: OVER_LIMIT, route }
  return { canUseModel: true, route }
}
