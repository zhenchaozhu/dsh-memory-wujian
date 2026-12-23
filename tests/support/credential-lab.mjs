// Interactive, disposable QA adapter (not packaged with the plugin). One JSON command per line.
import { createInterface } from 'node:readline'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { legacyWriter } from './legacy-credential-fixture.mjs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { consolidationHost } from './consolidation-host.mjs'
import { fakeSession, memoryTool, systemPromptOf, until } from './extraction-host.mjs'

// Only synthetic services: even an accidentally supplied endpoint or redirect cannot leave loopback.
const nativeFetch = globalThis.fetch
globalThis.fetch = (url, options) => {
  const target = new URL(url)
  if (target.protocol !== 'http:' || target.hostname !== '127.0.0.1') throw new Error('loopback only')
  return nativeFetch(target, { ...options, redirect: 'error' })
}
const cleanup = [], t = { after: fn => cleanup.push(fn) }
const lines = createInterface({ input: process.stdin, terminal: false })
const commands = lines[Symbol.asyncIterator]()
const print = value => process.stdout.write(JSON.stringify(value) + '\n')
const home = mkdtempSync(join(tmpdir(), 'credential-lab-'))
cleanup.push(() => rmSync(home, { recursive: true, force: true }))
try {
  if (process.argv.includes('--legacy')) {
    print({ seedReady: true, home })
    const seed = JSON.parse((await commands.next()).value)
    if (seed.op !== 'seed') throw new Error('expected seed')
    const { db, old, close } = await legacyWriter(home)
    try {
      for (const input of seed.items ?? []) old.createItem(home, input)
      for (const [position, text] of (seed.blocked ?? []).entries()) db.prepare('INSERT INTO blocked VALUES (?,?)').run(position, text)
      // A store whose owner had switched vector retrieval on: the upgrade drops these settings (ADR-0005).
      for (const [key, value] of Object.entries({ vector_enabled: true, vector_base_url: 'http://127.0.0.1:9/v1', vector_model: 'emb-1' })) {
        db.prepare('INSERT INTO local_config VALUES (?,?)').run(key, JSON.stringify(value))
      }
    } finally { close() }
    print({ seeded: true, home }) // QA may now inspect a closed v0.6.0 store before the first plugin action.
    if (JSON.parse((await commands.next()).value).op !== 'start') throw new Error('expected start')
  }
  await serve(await consolidationHost(t, { home }))
} finally {
  for (const fn of cleanup.reverse()) await fn()
  globalThis.fetch = nativeFetch
}

async function serve(host) {
  const { port } = JSON.parse(readFileSync(join(host.home, 'memory/plugin-endpoint.json'), 'utf8'))
  const replies = new Map()
  host.reply(call => {
    if (replies.has(call.purpose)) return JSON.stringify(replies.get(call.purpose))
    if (call.purpose === 'memory-consolidation') return '{"merges":[]}'
    // Deterministic model: echo only the latest user turn actually received, never the test's original input.
    const prompt = call.messages.flatMap(message => message.content.map(block => block.text)).join('\n')
    const conversation = prompt.split('\n## 对话\n').at(-1)
    const turn = conversation.split(/\n(?=\[(?:用户|助手) )/).filter(part => part.startsWith('[用户 ')).at(-1)
    const content = turn?.replace(/^\[用户 [^\]]+\] /, '').trim()
    return JSON.stringify({ operations: content ? [{ op: 'add', type: 'project', content, why: '合成项目约定' }] : [] })
  })
  print({ ready: true, home: host.home, pluginURL: `http://127.0.0.1:${port}` })
  const actions = {
    api: ({ path, method, body }) => host.call(path, method, body),
    tool: ({ args, session = randomUUID() }) => memoryTool(host, args, { id: session }),
    // What a new session's system prompt carries (ADR-0006); the model reads the rest with the `tool` op.
    recall: () => ({ system: systemPromptOf(host, { id: randomUUID() }) }),
    turn: async ({ user, assistant, close = false }) => {
      const { session, turn } = fakeSession(host)
      turn(user, assistant)
      if (close) for (const hook of host.handlers.get('session/disposed') ?? []) await hook(session)
      return { session: session.id }
    },
    reply: ({ purpose, result }) => { replies.set(purpose, result); return true },
    consolidate: () => host.consolidate(),
    waitItem: ({ content }) => until(async () => (await host.call('/product/memory/items')).data.items.some(row => row.content === content), 'item'),
    // Return the receiver-side body (never Authorization), so QA can make its own assertions in memory.
    received: () => ({ auxiliary: host.calls.map(({ purpose, system, messages }) => ({ purpose, system, messages })) }),
  }
  for await (const line of commands) {
    try {
      const command = JSON.parse(line)
      if (command.op === 'stop') break
      if (!Object.hasOwn(actions, command.op)) throw new Error('unknown operation')
      print({ ok: true, result: await actions[command.op](command) })
    } catch (error) { print({ ok: false, status: error.status ?? 400 }) }
  }
}
