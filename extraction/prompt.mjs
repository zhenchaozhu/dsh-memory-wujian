// The extraction request's text and the check of its answer. The fixed instructions and output
// format are the system prompt, identical for every request so a provider can cache them; the
// user message holds the variable parts: time zone, "关于我", related memories, conversation.

import { redactCredentialLiterals } from '../store/credentials.mjs'

export const CONTENT_LIMIT = 200
export const WHY_LIMIT = 160
const TYPES = ['user', 'feedback', 'project', 'reference']
const SECTION_DEFINITIONS = Object.freeze([
  { name: 'Preference signals', keys: ['Preference signals', 'preferenceSignals', 'preference_signals'], type: 'feedback', core: true },
  { name: 'Reusable knowledge', keys: ['Reusable knowledge', 'reusableKnowledge', 'reusable_knowledge'], type: 'project', core: false },
  { name: 'Failures and how to do differently', keys: ['Failures and how to do differently', 'failuresAndHowToDoDifferently', 'failures'], type: 'feedback', core: false },
  { name: 'References', keys: ['References', 'references'], type: null, core: false },
])
// Bounds inside the 32 KB input, so the conversation keeps most of it.
const ABOUT_BYTES = 6144
const MEMORY_BYTES = 10240

export const SYSTEM = `你负责从一段对话中提取可供后台整理的长期记忆候选。只记半年后仍然有用的稳定事实，并按四个区块输出：Preference signals、Reusable knowledge、Failures and how to do differently、References。
用户消息是偏好判断的主要证据，工具调用和工具输出是项目事实与失败经验的主要证据，助手文本只作补充。不要记一次性要求、当前任务进度、可以从代码或文档直接查到的常识、“关于我”中已经写明的事实，或无法转化为未来做法的失败。
前三个区块中的每条候选使用 { "content": "可独立理解的一句话", "why": "半年后仍然有用的理由", "durability": "permanent | temporary", "expiresAt": "临时条目的绝对时间", "projectScoped": true | false }。content 不超过 ${CONTENT_LIMIT} 字，why 不超过 ${WHY_LIMIT} 字。Preference signals 默认是账号级核心偏好，Reusable knowledge 和 Failures and how to do differently 默认是普通记忆。失败区块必须同时提供 howToDoDifferently，只有能转化为可复用做法的失败才保留。
References 中只保留路径、命令、API、错误信息和来源线索，格式为 { "kind": "path | command | api | error | source", "value": "线索", "why": "用途" }。References 是整理和查找证据，不会成为用户可管理的独立记忆类型。
涉及时间的内容一律写成绝对日期（例如 2026-12-09），不要写“今天”“明天”“下周”等相对说法；以该条消息的发送时间和时区为准换算。临时事项用 durability: "temporary"，并给出带时区的 ISO 8601 绝对时间 expiresAt。用户说“这个项目……”“这个仓库……”时 projectScoped 为 true，否则为 false。
只输出一个 JSON 对象，不要输出其他文字：
{ "Preference signals": [], "Reusable knowledge": [], "Failures and how to do differently": [], "References": [] }
四个键都必须存在且为数组。没有值得记住的内容时输出四个空数组。旧版本 { "operations": [...] } 仍可被系统兼容读取，但不要主动使用旧格式。`

const bytes = text => Buffer.byteLength(text, 'utf8')

function cut(text, limit) {
  if (bytes(text) <= limit) return text
  let out = ''
  for (const char of text) { if (bytes(out + char) > limit - 3) break; out += char }
  return out + '…'
}

/** The Host's own zone: the fallback for a session whose policy never carried the workbench's. */
export const hostZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone

/** Wall time of `time` in `timeZone`: `YYYY-MM-DD HH:mm <IANA name> UTC±hh:mm`. */
export function sentAt(time, timeZone = hostZone()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit',
    day: '2-digit', hour: '2-digit', minute: '2-digit', timeZoneName: 'longOffset' }).formatToParts(new Date(time)).map(part => [part.type, part.value]))
  const offset = parts.timeZoneName === 'GMT' ? '+00:00' : parts.timeZoneName.slice(3)
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute} ${timeZone} UTC${offset}`
}

const line = (message, timeZone) => {
  const role = message.role === 'user' ? '用户' : message.role === 'tool' ? '工具证据' : '助手'
  return `[${role} ${sentAt(message.time, timeZone)}] ${message.text}`
}

/** The context sections before the conversation, each within its own byte bound. */
export function contextText({ about, memories, referenceHints = [], timeZone = hostZone() }) {
  about = redactCredentialLiterals(about)
  const parts = [`时区：${timeZone}（下方每条消息标注的发送时间均为该时区的本地时间）`]
  parts.push(`## 关于我（用户在人设中已写明，不要重复提取）\n${about ? cut(about, ABOUT_BYTES) : '（空）'}`)
  const known = []
  let used = 0
  for (const item of memories) {
    const entry = `- id=${item.id} type=${item.type}${item.workspace ? ' 项目内' : ''}${item.pinned ? ' 用户已确认' : ''}：${redactCredentialLiterals(item.content)}`
    if (used + bytes(entry) + 1 > MEMORY_BYTES) break
    known.push(entry); used += bytes(entry) + 1
  }
  parts.push(`## 已有记忆（与本段最相近的 ${known.length} 条）\n${known.join('\n') || '（无）'}`)
  const hints = referenceHints.map(reference => `- ${reference.kind}：${redactCredentialLiterals(reference.value)}（${redactCredentialLiterals(reference.why)}）`)
  parts.push(`## 参考线索（仅作整理和查找证据，不要单独创建记忆类型）\n${hints.join('\n') || '（无）'}`)
  return parts.join('\n\n')
}

/**
 * The longest prefix of `messages` that fits `budget` bytes, as request text. Every user message
 * is kept; assistant replies are dropped from the earliest until it fits. When the user messages
 * alone are over the budget, only the first ones (in event order) are taken and `rest` holds the
 * messages left for the next segment; a single user message over the budget is cut.
 * @returns {{ text: string, taken: object[], rest: object[] }}
 */
export function conversationText(messages, budget, timeZone = hostZone()) {
  const head = '## 对话'
  const render = message => line(message, timeZone)
  const fits = list => bytes([head, ...list.map(render)].join('\n')) <= budget
  const kept = [...messages]
  while (!fits(kept)) {
    const index = kept.findIndex(message => message.role === 'assistant')
    if (index < 0) break
    kept.splice(index, 1)
  }
  let taken = kept
  if (!fits(taken)) {
    taken = []
    for (const message of kept) { if (!fits([...taken, message])) break; taken.push(message) }
    if (!taken.length) taken = [{ ...kept[0], text: cut(kept[0].text, budget - bytes(`${head}\n${render({ ...kept[0], text: '' })}`)) }]
  }
  const last = taken.at(-1)?.seq ?? -1
  return { text: [head, ...taken.map(render)].join('\n'), taken, rest: messages.filter(message => message.seq > last) }
}

const fenced = text => text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')

/**
 * The operations of a model answer, each checked against the output format; an operation that
 * breaks it, or gives no reason, is dropped. A non-JSON answer, or one without an `operations`
 * array, throws: the request failed and the segment is retried.
 */
export function parseOperations(text) {
  return parseOperationsValue(parseJson(text))
}

function parseJson(text) {
  try { return JSON.parse(fenced(text)) } catch { throw Object.assign(new Error('提取结果不是 JSON'), { code: 'INVALID_JSON' }) }
}

function parseOperationsValue(value) {
  if (!value || !Array.isArray(value.operations)) throw Object.assign(new Error('提取结果缺少 operations 数组'), { code: 'INVALID_SHAPE' })
  return value.operations.flatMap(operation => {
    const op = checked(operation)
    return op ? [op] : []
  })
}

/**
 * Parse the four-section extraction contract. The legacy flat operations contract remains
 * accepted so old providers and stored fixtures can be retried without data loss.
 * @returns {{ operations: object[], references: object[], sections: object }}
 */
export function parseExtraction(text) {
  const value = parseJson(text)
  if (Array.isArray(value?.operations)) return { operations: parseOperationsValue(value), references: [], sections: {} }
  if (!value || typeof value !== 'object') throw Object.assign(new Error('提取结果不是对象'), { code: 'INVALID_SHAPE' })
  const source = value.sections && typeof value.sections === 'object' ? value.sections : value
  const sections = {}, operations = [], references = []
  for (const definition of SECTION_DEFINITIONS) {
    const key = definition.keys.find(candidate => Array.isArray(source[candidate]))
    if (!key) throw Object.assign(new Error(`提取结果缺少 ${definition.name} 区块`), { code: 'INVALID_SHAPE' })
    const entries = source[key]
    sections[definition.name] = entries
    if (!definition.type) {
      const parsed = entries.map(parseReference)
      if (parsed.some(reference => !reference)) throw Object.assign(new Error(`${definition.name} 区块结构不完整`), { code: 'INVALID_SHAPE' })
      references.push(...parsed)
      continue
    }
    for (const entry of entries) {
      const operation = checkedCandidate(entry, definition)
      if (operation) operations.push(operation)
    }
  }
  return { operations, references, sections }
}

function checkedCandidate(value, definition) {
  if (!value || typeof value !== 'object') return null
  const why = typeof value.why === 'string' ? value.why.trim() : ''
  if (!why || [...why].length > WHY_LIMIT) return null
  const reusable = definition.name === 'Failures and how to do differently'
  const how = typeof value.howToDoDifferently === 'string' ? redactCredentialLiterals(value.howToDoDifferently).trim() : ''
  if (reusable && (!how || ![...how].length)) return null
  const original = typeof value.content === 'string' ? redactCredentialLiterals(value.content).trim() : ''
  if (!original) return null
  const content = reusable ? how : original
  if (!content || [...content].length > CONTENT_LIMIT) return null
  if (value.op === 'update' && (typeof value.targetId !== 'string' || !value.targetId)) return null
  const type = TYPES.includes(value.type) && value.type !== 'reference' ? value.type : definition.type
  const durability = value.durability ?? 'permanent'
  if (!['permanent', 'temporary'].includes(durability)) return null
  if (durability === 'temporary' && !Number.isFinite(Date.parse(value.expiresAt))) return null
  if (value.op === 'skip') return null
  const projectScoped = value.projectScoped === true
  return { op: value.op === 'update' ? 'update' : 'add', targetId: value.targetId, type, durability,
    scope: projectScoped ? 'workspace' : 'account', isCore: definition.core && !projectScoped && durability === 'permanent',
    projectScoped, ...(durability === 'temporary' ? { expiresAt: value.expiresAt } : {}), content }
}

function parseReference(value) {
  const raw = value
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const rawContent = typeof raw.value === 'string' ? raw.value : typeof raw.content === 'string' ? raw.content : ''
  const content = redactCredentialLiterals(rawContent).trim()
  const kind = typeof raw.kind === 'string' ? raw.kind : ''
  const why = typeof raw.why === 'string' ? redactCredentialLiterals(raw.why).trim() : ''
  if (!content || content.length > 500 || !['path', 'command', 'api', 'error', 'source'].includes(kind) || !why || [...why].length > WHY_LIMIT) return null
  return { kind, value: content, why }
}

function checked(value) {
  if (!value || typeof value !== 'object' || !['add', 'update', 'skip'].includes(value.op)) return null
  const why = typeof value.why === 'string' ? value.why.trim() : ''
  if (!why || [...why].length > WHY_LIMIT) return null
  if (value.op === 'skip') return { op: 'skip' }
  const content = typeof value.content === 'string' ? redactCredentialLiterals(value.content) : ''
  if (!content || [...content].length > CONTENT_LIMIT || !TYPES.includes(value.type)) return null
  const durability = value.durability ?? 'permanent'
  if (!['permanent', 'temporary'].includes(durability)) return null
  if (durability === 'temporary' && !Number.isFinite(Date.parse(value.expiresAt))) return null
  if (value.op === 'update' && (typeof value.targetId !== 'string' || !value.targetId)) return null
  return { op: value.op, targetId: value.targetId, type: value.type, durability, content, projectScoped: value.projectScoped === true,
    ...(durability === 'temporary' ? { expiresAt: value.expiresAt } : {}) }
}
