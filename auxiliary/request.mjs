// One auxiliary model request (自动提取, later 记忆整理): never part of a conversation, but billed
// like one. Follows the DSH session-title plugin's execution policy (dsh-session-title-llm):
// the route is prepared through `llm.prepareCall`, the input is bounded in UTF-8 bytes, the
// output by a fixed token cap, the whole call by a deadline, and thinking is off (or at the
// route's lowest effort when it cannot be turned off).
//
// The account's dedicated model and daily limit come in as `hooks` (auxiliary/budget.mjs budgetHooks).
// The caller records the usage of every request the provider reported usage for (store/usage.mjs
// recordUsage): the returned `usage`, or on a failure `error.usage` when the stream carried one before
// failing (a provider error event, an answer cut off by the deadline). A failure without it is not recorded.
//   route(defaultRoute)   -> the route to use; a configured provider/model pair replaces the session's
//   admit(request)        -> false to postpone the request (e.g. over the daily cap); nothing is sent
//   settle(request, out)  -> called once per sent request with its result or error, for accounting

/** Single-request bounds from the spec (辅助请求的模型与成本控制). */
export const AUX_LIMITS = Object.freeze({ maxInputBytes: 32768, maxOutputTokens: 1000, timeoutMs: 30000 })

export class AuxPostponed extends Error {}

/** "off" when the route can turn thinking off, else its lowest effort; none for a non-reasoning route. */
export function minimalEffort(model) {
  const efforts = (model?.reasoning?.efforts ?? []).map(effort => effort.id)
  // pi-ai's levels from lowest; an effort it does not name keeps its listed position after them.
  const rank = id => { const index = LEVELS.indexOf(id); return index < 0 ? LEVELS.length + efforts.indexOf(id) : index }
  return efforts.sort((a, b) => rank(a) - rank(b))[0]
}
const LEVELS = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/**
 * The fixed category of a failed request, the only part of it that is stored or logged: a
 * provider's message can quote the request (the user's words) or carry account details.
 * @returns {'timeout' | 'aborted' | `http_${number}` | 'invalid_json' | 'invalid_shape' | 'provider_error'}
 */
export function failureCategory(error) {
  if (error?.code === 'AUX_TIMEOUT') return 'timeout'
  if (error?.name === 'AbortError' || error?.code === 'ABORTED') return 'aborted'
  const status = error?.status ?? error?.failure?.status
  if (Number.isInteger(status) && status >= 100 && status <= 599) return `http_${status}`
  if (error?.code === 'INVALID_JSON') return 'invalid_json'
  if (error?.code === 'INVALID_SHAPE') return 'invalid_shape'
  return 'provider_error'
}

const timeoutError = ms => Object.assign(new Error(`辅助请求超过 ${ms} 毫秒未完成`), { code: 'AUX_TIMEOUT' })

/**
 * @param {{ prepareCall: Function }} llm the DSH llm service
 * @param {{ route: { provider: string, model: string }, system: string, input: string, sessionId?: string,
 *   purpose: string, signal?: AbortSignal, limits?: typeof AUX_LIMITS }} request
 * @param {{ route?: Function, admit?: Function, settle?: Function }} [hooks]
 * @returns {Promise<{ text: string, finish: object, route: object, reasoningEffort?: string, inputBytes: number, usage?: object }>}
 * @throws {AuxPostponed} when `admit` declines; any other error means the request failed, with
 *   `usage` (a DSH TokenUsage) when the provider reported it
 */
export async function auxRequest(llm, request, hooks = {}) {
  const limits = request.limits ?? AUX_LIMITS
  const inputBytes = Buffer.byteLength(request.system + request.input, 'utf8')
  if (inputBytes > limits.maxInputBytes) throw new Error(`辅助请求输入 ${inputBytes} 字节，超过上限 ${limits.maxInputBytes}`)
  const route = hooks.route?.(request.route) ?? request.route
  if (!route?.provider || !route?.model) throw new Error('没有可用的模型路由')
  if (hooks.admit && !(await hooks.admit({ ...request, route, inputBytes }))) throw new AuxPostponed('辅助请求被推迟')
  const deadline = AbortSignal.timeout(limits.timeoutMs)
  const signal = request.signal ? AbortSignal.any([request.signal, deadline]) : deadline
  const sent = { ...request, route, inputBytes }
  let usage
  try {
    const call = await llm.prepareCall({ ...route, maxTokens: limits.maxOutputTokens }, signal, (controls, model) => {
      const effort = minimalEffort(model)
      return { ...controls, ...(effort === undefined ? {} : { reasoningEffort: effort }) }
    })
    const messages = [{ role: 'user', content: [{ type: 'text', text: request.input }], source: { kind: 'dsh-memory-jzt' } }]
    const options = { ...call.config, system: request.system, messages,
      ...(request.sessionId ? { sessionId: request.sessionId } : {}), purpose: request.purpose, signal }
    let text = '', finish
    const blocks = new Map()
    for await (const chunk of call.stream(options)) {
      signal.throwIfAborted()
      if (chunk.type === 'text-delta') text += chunk.text
      else if (chunk.type === 'block-end' && chunk.block?.type === 'text') blocks.set(chunk.index, chunk.block.text)
      else if (chunk.type === 'usage') usage = chunk.usage
      else if (chunk.type === 'finish') finish = chunk.reason
    }
    signal.throwIfAborted()
    if (finish?.kind === 'error' || finish?.kind === 'aborted') {
      throw Object.assign(new Error(finish.failure?.message ?? '辅助请求失败'),
        { code: finish.kind === 'aborted' ? 'ABORTED' : finish.failure?.code, status: finish.failure?.status })
    }
    if (blocks.size) text = [...blocks.entries()].sort(([a], [b]) => a - b).map(([, value]) => value).join('')
    const result = { text, finish: finish ?? { kind: 'stop' }, route, reasoningEffort: call.config.reasoningEffort, inputBytes, usage }
    hooks.settle?.(sent, result)
    return result
  } catch (error) {
    const failure = deadline.aborted && !request.signal?.aborted ? timeoutError(limits.timeoutMs) : error
    if (usage && failure && typeof failure === 'object') failure.usage = usage
    hooks.settle?.(sent, { error: failure })
    throw failure
  }
}
