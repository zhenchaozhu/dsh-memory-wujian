// The plugin started on a Cordis-shaped host with sessions that emit DSH session events and an
// `llm` service whose prepared calls answer from a script. Shared by the extraction tests.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as plugin from '../../index.mjs'
import { hostEffects } from './host-effects.mjs'

const wait = ms => new Promise(done => setTimeout(done, ms))

// What DSH session persistence holds: every fake session's header and log, kept across Host
// restarts and after the session closes. Read through `sessionPersistence.open(id, 'read')`.
const persisted = new Map()
const sessionPersistence = () => ({
  stat: async () => undefined,
  async open(id, access) {
    const stored = persisted.get(id)
    if (!stored) throw Object.assign(new Error(`session ${id} not found`), { name: 'SessionPersistenceNotFoundError' })
    return { id, header: stored.header, inheritedEventCount: 0, access, close: async () => {},
      read: async (offset = 0, length) => ({ eventState: 'owned', events: stored.log.slice(offset, length === undefined ? undefined : offset + length) }) }
  },
})

export async function until(read, label, timeout = 3000) {
  const deadline = Date.now() + timeout
  for (;;) {
    const value = await read()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`等待超时：${label}`)
    await wait(10)
  }
}

/**
 * @param {object} t node:test context
 * @param {{ idleMs?: number, models?: Record<string, object>, about?: string, home?: string, extraction?: object }} options
 *   `home`: an existing account home, for a restarted Host on the same store.
 *   `extraction`: further extraction options (e.g. stopMs).
 *   `models` maps a model id to the metadata prepareCall reports (e.g. its reasoning efforts).
 *   `usage`: the DSH TokenUsage each request reports.
 *   `now`: the plugin's clock (config.now), for days and the daily limit.
 *   `consolidation`: the plugin's consolidation options (config.consolidation).
 *   `services`: further Host services, read with `ctx.get(name)` (e.g. `credentials`).
 */
export async function extractionHost(t, { idleMs = 30, models = {}, about, extraction = {}, usage = { inputTokens: 10, outputTokens: 5 },
  home = mkdtempSync(join(tmpdir(), 'memory-extract-')), now, persistence, consolidation, services = {} } = {}) {
  if (about !== undefined) writeFileSync(join(home, 'USER.md'), about)
  const handlers = new Map(), effects = hostEffects(), warnings = [], calls = [], contexts = new Map(), tools = new Map(), sections = new Map()
  let answer = () => '{"operations":[]}'
  const llm = {
    async prepareCall(config, signal, configure) {
      const { provider, model, ...controls } = config
      const info = { provider, id: model, ...(models[model] ?? {}) }
      const chosen = configure ? configure(controls, info) : controls
      if (chosen.reasoningEffort !== undefined && !info.reasoning?.efforts.some(effort => effort.id === chosen.reasoningEffort)) throw new Error('UNSUPPORTED_REASONING_EFFORT')
      const resolved = { provider, model, ...chosen }
      return { config: resolved, async *stream(options) {
        calls.push({ ...options, prepared: resolved, prepareSignal: signal })
        const reply = await answer(options)
        if (reply instanceof Error) throw reply
        // `{ finish, usage? }`: the stream ends with that finish reason (e.g. a provider error) after its usage.
        if (reply?.finish) {
          if (reply.usage) yield { type: 'usage', usage: reply.usage }
          yield { type: 'finish', reason: reply.finish }
          return
        }
        yield { type: 'text-delta', index: 0, text: reply }
        yield { type: 'usage', usage }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } }
    },
  }
  const ctx = {
    on(name, fn) { if (!handlers.has(name)) handlers.set(name, []); handlers.get(name).push(fn) },
    emit(name, ...args) { for (const fn of handlers.get(name) ?? []) fn(...args) },
    logger: { warn: message => warnings.push(String(message)), info() {} },
    effect: effects.effect,
    systemPrompt: { section: s => sections.set(s.name, s.text), getSectionOrder: () => 0, context: c => contexts.set(c.name, c.text), getContextOrder: () => 0 },
    tools: { register: definition => { tools.set(definition.name, definition); return () => {} } },
    sessions: { get: () => undefined }, sessionPersistence: persistence ?? sessionPersistence(),
    llm,
    get: name => services[name],
  }
  plugin.apply(ctx, { home, extraction: { idleMs, ...extraction }, ...(now ? { now } : {}), ...(consolidation ? { consolidation } : {}) })
  await effects.started()
  const dispose = effects.stop
  t.after(async () => { await dispose(); rmSync(home, { recursive: true, force: true }) })
  // The plugin's internal API, as the settings page reaches it through the carrier.
  const { port, secret } = JSON.parse(readFileSync(join(home, 'memory/plugin-endpoint.json'), 'utf8'))
  async function call(path, method = 'GET', body) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, { method,
      headers: { 'content-type': 'application/json', 'x-memory-plugin-secret': secret }, ...(body ? { body: JSON.stringify(body) } : {}) })
    return { status: response.status, data: await response.json() }
  }
  return { home, ctx, calls, warnings, contexts, sections, handlers, tools, dispose, call, reply: fn => { answer = fn } }
}

/** One memory tool call as the executor makes it, from session `id` in `cwd`. */
export const memoryTool = (host, args, { id = 'tool-session', cwd = '/w1' } = {}) => host.tools.get('memory').execute(args,
  { callId: 'c', name: 'memory', arguments: args, agent: { session: { id, header: { cwd } } }, signal: new AbortController().signal })

/** The memory plugin's system prompt section as a session `id` in `cwd` gets it (ADR-0006: nothing else carries memory). */
export const systemPromptOf = (host, { id = 'prompt-session', cwd = '/w1' } = {}) =>
  host.sections.get('dsh-memory-jzt')?.({ agent: { session: { id, header: { cwd } } } }) ?? ''

/**
 * Everything of memory a session `id` in `cwd` can get: its system prompt section, then every file the
 * index names as the memory tool's `read` returns it (ADR-0006).
 */
export async function visibleMemory(host, { id = 'prompt-session', cwd = '/w1' } = {}) {
  const system = systemPromptOf(host, { id, cwd }), paths = [...system.matchAll(/→ (\S+)/g)].map(match => match[1])
  const reads = []
  for (const path of paths) reads.push((await memoryTool(host, { action: 'read', path }, { id, cwd })).text ?? '')
  return [system, ...reads].join('\n')
}

let sessions = 0
/** A live session: `turn` appends one user message and the assistant's reply as DSH events. */
export function fakeSession(host, { id = `session-${++sessions}`, cwd = '/w1', model = 'chat-model', origin } = {}) {
  const log = [], turnOf = { n: 0 }
  const session = {
    id, header: { id, cwd, ...(origin ? { origin } : {}) },
    get seq() { return log.length },
    snapshotEvents: (from = 0, to = log.length) => Object.freeze(log.slice(from, to)),
    requestHeader: () => ({ config: { provider: 'loop', model } }),
  }
  persisted.set(id, { header: session.header, log })
  const append = (type, data, time = Date.now()) => {
    const event = { type, seq: log.length, time, data }
    log.push(event)
    host.ctx.emit('session/event', session, event)
    return event
  }
  /**
   * One turn. `user` is the user's text; `extra` adds events inside the turn before the reply
   * (tool calls, injected context); `time` is the user message's send time.
   */
  function turn(user, reply = '好的', { time = Date.now(), extra = [] } = {}) {
    const turn = ++turnOf.n
    append('turn/start', { turn })
    append('user/message', { role: 'user', content: [{ type: 'text', text: user }], source: { kind: 'user' } }, time)
    for (const [type, data] of extra) append(type, data)
    append('assistant/message', { turn, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: reply }], source: { kind: 'model' } }, stream: [] })
    append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  return { session, log, append, turn }
}

export const ops = (...operations) => JSON.stringify({ operations })
