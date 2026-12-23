// The account's rules for auxiliary requests (辅助请求的模型与成本控制), as auxRequest hooks: a
// configured provider/model pair replaces the default route, and nothing is sent once today's
// auxiliary usage is over the daily limit. A caller resolves its route once with `route` (it needs
// the route before the request, e.g. to skip when there is none), passes `admit` to auxRequest, and
// records each request's usage with store/usage.mjs recordUsage.
import { readAuxConfig } from '../store/config.mjs'
import { getTodayUsage } from '../store/usage.mjs'

/** The dedicated route, or undefined when none is configured. */
export function dedicatedRoute(home) {
  const { provider, model } = readAuxConfig(home)
  return provider && model ? { provider, model } : undefined
}

/** Whether today's auxiliary usage, as of `now`, is over the daily limit (超出); exactly at it is not yet. */
export function overDailyLimit(home, now = new Date()) {
  return getTodayUsage(home, now).total > readAuxConfig(home).dailyLimit
}

/**
 * auxRequest hooks; `admit` declining makes auxRequest throw AuxPostponed before anything is sent.
 * @param {{ now?: () => Date }} [options] the plugin's clock (auxiliary/clock.mjs)
 */
export function budgetHooks(home, { now = () => new Date() } = {}) {
  return {
    route: defaultRoute => dedicatedRoute(home) ?? defaultRoute,
    admit: () => !overDailyLimit(home, now()),
  }
}
