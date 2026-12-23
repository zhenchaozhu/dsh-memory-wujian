// What automatic extraction reads from a session log: the user's own messages, assistant replies,
// and tool evidence after the cursor, each with its event seq and send time. Injected user-role
// messages (runtime context, instruction documents, skills, compaction checkpoints, working set)
// remain excluded by their source.

import { redactCredentialLiterals } from '../store/credentials.mjs'

// The session id the product schedule plugin gives every scheduled execution:
// agent-harness agent-client/host/schedule-plugin/execution.mjs, `session-schedule-run-${randomUUID()}`.
const SCHEDULED_RUN_ID = /^session-schedule-run-/

const textOf = content => typeof content === 'string' ? content
  : (content ?? []).filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('\n')

const argumentsOf = value => typeof value === 'string' ? value : JSON.stringify(value ?? '')

const toolCallOf = event => {
  if (event.type !== 'tool/call' || !event.data) return null
  const { name, arguments: args } = event.data
  const text = redactCredentialLiterals(`工具：${typeof name === 'string' ? name : '未知工具'}\n参数：${argumentsOf(args)}`)
  return text ? { role: 'tool', kind: 'call', seq: event.seq, time: event.time, text } : null
}

const toolResultOf = event => {
  if (event.type !== 'tool/result' || event.data?.message?.role !== 'tool') return null
  const message = event.data.message
  const result = redactCredentialLiterals(textOf(message.content))
  if (!result) return null
  const callId = typeof message.toolCallId === 'string' ? ` ${message.toolCallId}` : ''
  return { role: 'tool', kind: 'result', seq: event.seq, time: event.time, text: `工具输出${callId}\n${result}` }
}

/** One extractable message of `event`, or null. */
function messageOf(event) {
  if (event.type === 'user/message' && event.data?.source?.kind === 'user') {
    const text = redactCredentialLiterals(textOf(event.data.content))
    return text ? { role: 'user', seq: event.seq, time: event.time, text } : null
  }
  if (event.type === 'assistant/message' && event.data?.message?.role === 'assistant') {
    const text = redactCredentialLiterals(textOf(event.data.message.content))
    return text ? { role: 'assistant', seq: event.seq, time: event.time, text } : null
  }
  return toolCallOf(event) ?? toolResultOf(event)
}

/**
 * Sessions never extracted whatever their policy: subagent sessions and scheduled executions,
 * the latter known only by their id; what the first message says does not count.
 */
export function unattended(session) {
  const header = session.header ?? {}
  if (header.origin === 'subagent' || (header.delegationDepth ?? 0) > 0) return true
  return SCHEDULED_RUN_ID.test(session.id)
}

/**
 * The new content from `start`: messages in completed turns (all of them when `whole`, for a
 * session closing mid-turn) and `end`, the seq the cursor moves to once they are extracted.
 * @returns {{ messages: object[], end: number }}
 */
export function newContent(events, start, whole) {
  let end = events.length
  if (!whole) {
    const last = events.findLastIndex(event => event.type === 'turn/end' || event.type === 'turn/start')
    if (last < start) return { messages: [], end: start }
    end = events[last].type === 'turn/end' ? last + 1 : events.findLastIndex(event => event.type === 'turn/end') + 1
    if (end <= start) return { messages: [], end: start }
  }
  const messages = []
  for (const event of events.slice(start, end)) { const message = messageOf(event); if (message) messages.push(message) }
  return { messages, end }
}

/** Characters the user wrote, whitespace aside: the 30-character threshold counts these. */
export const userChars = messages => messages.filter(message => message.role === 'user')
  .reduce((sum, message) => sum + [...message.text.replace(/\s+/g, '')].length, 0)
