// The memory tool: the model reads long-term memory when a task needs it (ADR-0006: read a domain
// file from the index, or search for one), and saves, updates and forgets when the user asks. A
// session without memory never sees it (a step-time `when` condition), and every call reads the
// policy again.
import { openStore } from '../store/db.mjs'
import { createItem, deleteItem, getItem, updateItem } from '../store/memory.mjs'
import { readPolicy, sessionWorkspace } from '../store/policy.mjs'
import { searchMemories } from '../store/search.mjs'
import { queryTerms } from '../store/memory-index.mjs'
import { recordUse } from '../store/injection.mjs'
import { fileOf, readFile, visibleFiles } from '../store/memory-view.mjs'

export const TOOL_NAME = 'memory'
const ACTIONS = ['read', 'search', 'save', 'update', 'forget']
const TYPES = ['user', 'feedback', 'project', 'reference']
const LIMIT = 10, TERM_LIMIT = 8
const TRUNCATED = `查询已截断为前 ${TERM_LIMIT} 个关键词，请只用关键词查询。`

const DESCRIPTION = `读写用户的长期记忆。任务可能依赖以前的约定时用 read、search 查；只在用户明确要求记住、修改或忘记，或纠正以前的说法时用 save、update、forget，完成后在回复中告诉用户结果。
- read（读取）：path 用记忆索引里的路径，返回该领域文件的记忆原文（每条带 id 和 version）；加上 topic 只返回这个主题。
- search（搜索）：用关键词 query 找可能相关的领域文件，只返回路径、领域名、命中的主题和条数，不含原文；再用 read 读取。
- save（保存）：content 写成一句可单独看懂的话。用户说“这个项目……”时设 projectScoped 为 true，只在当前工作区生效。临时事项给 expiresAt（带时区的绝对时间）。记忆的范围、核心偏好和目录归属由系统根据证据整理。
- update（更新）：新要求与已有记忆冲突时，先 read 找到条目，再用它的 id 改写 content，不要另存一条。
- forget（忘记）：给 query 时，只命中一条直接删除；命中多条时只返回 candidates、不删除，请把候选列给用户确认，再用选中条目的 id 调用 forget。忘记的内容以后不会被自动记住。
`

const PARAMETERS = {
  type: 'object', additionalProperties: false, required: ['action'],
  properties: {
    action: { type: 'string', enum: ACTIONS, description: 'read 读取、search 搜索、save 保存、update 更新、forget 忘记' },
    path: { type: 'string', description: 'read：记忆索引里的路径，如 account/_inbox.md' },
    topic: { type: 'string', description: 'read 可选：只读该文件里的这个主题，用索引里列出的主题名' },
    content: { type: 'string', description: 'save、update：记忆内容，一句完整的话，最多 500 字' },
    projectScoped: { type: 'boolean', description: 'save：用户说“这个项目……”时为 true，条目只在当前工作区生效' },
    expiresAt: { type: 'string', description: 'save、update：临时事项的到期时间，ISO 8601 绝对时间' },
    id: { type: 'string', description: 'update 必填；forget 确认某个候选时填它的 id' },
    version: { type: 'integer', description: 'update、forget：read 结果中的 version，可省略' },
    query: { type: 'string', description: 'forget、search：要查找的关键词' },
  },
}

const memoryOn = home => !!openStore(home).db?.prepare('SELECT enabled FROM settings WHERE id = 1').get()?.enabled

/** The calling session when memory is on for it now; read on every step and every call, never cached. */
function sessionOf(home, agent) {
  const id = agent?.session?.id
  const policy = id ? readPolicy(home, id) : null
  if (!policy?.enabled || !memoryOn(home)) return null
  return { id, workspace: sessionWorkspace(policy, agent.session, home) }
}

const visible = (item, workspace) => item && ['active', 'disabled'].includes(item.status) && (!item.workspace || item.workspace === workspace)
const view = item => ({
  id: item.id, content: item.content, ...(item.type ? { type: item.type } : {}), scope: item.scope, isCore: item.isCore, workspace: item.workspace,
  origin: item.origin, source: item.source, status: item.status,
  durability: item.durability, expiresAt: item.expiresAt, version: item.version, updatedAt: item.updatedAt,
  sourceLink: /^[\w-][\w.-]*$/.test(item.source ?? '') ? `session:${item.source}` : null,
})

function text(args, key, required) {
  const value = args[key]
  if (value === undefined && !required) return undefined
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${args.action} 需要文本参数 ${key}。`)
  return value.trim()
}

function target(home, args, session) {
  const item = getItem(home, text(args, 'id', true))
  if (!visible(item, session.workspace)) throw new Error('记忆不存在，请先用 read 读到条目的 id。')
  if (args.version !== undefined && !Number.isInteger(args.version)) throw new Error('version 必须是整数。')
  return { item, version: args.version ?? item.version }
}

function forget(home, args, session) {
  let item = args.id === undefined ? null : target(home, args, session)
  if (!item) {
    const matches = searchMemories(home, { query: text(args, 'query', true), workspace: session.workspace, limit: LIMIT + 1 })
    if (!matches.length) return { status: 'not_found', candidates: [] }
    // The search ORs the words, so one hit can share a single word only. Delete without asking
    // only when that one hit contains every word of the query; otherwise let the user confirm.
    const certain = matches.length === 1 && queryTerms(args.query).every(term => matches[0].content.includes(term))
    if (!certain) return { status: 'needs_confirmation', candidates: matches.slice(0, LIMIT).map(view),
      message: '没有唯一确定的记忆，没有删除。请把候选列给用户确认，再用选中条目的 id 调用 forget。' }
    item = { item: matches[0], version: matches[0].version }
  }
  deleteItem(home, item.item.id, item.version, { block: true })
  return { status: 'deleted', deleted: [view(item.item)] }
}

const filesOf = (home, session) => visibleFiles(home, session.workspace)

const ACTION = {
  read(home, args, session) {
    const result = readFile(filesOf(home, session), text(args, 'path', true), args.topic === undefined ? undefined : text(args, 'topic', true))
    if (result.error) return { status: 'not_found', ...result }
    // Reading is what counts as a use (ADR-0008): every item the model got back.
    recordUse(home, result.ids)
    const { ids, ...shown } = result
    return { status: 'read', ...shown }
  },
  save(home, args, session) {
    const content = text(args, 'content', true), expiresAt = text(args, 'expiresAt')
    if (args.type !== undefined && !TYPES.includes(args.type)) throw new Error('type 必须是 user、feedback、project 或 reference。')
    if (args.projectScoped !== undefined && typeof args.projectScoped !== 'boolean') throw new Error('projectScoped 必须是布尔值。')
    if (args.projectScoped && !session.workspace) throw new Error('当前会话没有工作区，无法保存只对这个项目生效的记忆。')
    const workspace = args.projectScoped ? session.workspace : null
    const input = { content, ...(args.type ? { type: args.type } : {}), workspace,
      isCore: !workspace && !expiresAt, ...(expiresAt ? { durability: 'temporary', expiresAt } : {}) }
    const { item, created } = createItem(home, input, { origin: 'conversation', source: session.id })
    return { status: created ? 'saved' : 'exists', item: view(item) }
  },
  update(home, args, session) {
    const { item, version } = target(home, args, session)
    const content = text(args, 'content'), expiresAt = text(args, 'expiresAt')
    if (args.type !== undefined && !TYPES.includes(args.type)) throw new Error('type 必须是 user、feedback、project 或 reference。')
    if (content === undefined && args.type === undefined && expiresAt === undefined) throw new Error('update 需要 content 或 expiresAt。')
    const patch = { version, ...(content ? { content } : {}), ...(args.type ? { type: args.type } : {}), ...(expiresAt ? { durability: 'temporary', expiresAt } : {}) }
    return { status: 'updated', item: view(updateItem(home, item.id, patch)) }
  },
  forget,
  // The same search as the settings page's, on at most TERM_LIMIT query terms (a pasted passage is
  // not a query), answered as the domain files that hold the hits, best first: paths, never content.
  async search(home, args, session) {
    const terms = queryTerms(text(args, 'query', true)), cut = terms.length > TERM_LIMIT
    const items = searchMemories(home, { terms: terms.slice(0, TERM_LIMIT), workspace: session.workspace, limit: LIMIT })
    const files = filesOf(home, session), found = []
    for (const item of items) {
      const domain = fileOf(files, item.id)
      if (!domain) continue
      const topic = domain.entries.find(entry => entry.id === item.id).topic
      const known = found.find(entry => entry.path === domain.logical)
      // Built up in place while the hits are walked, best first.
      if (!known) found.push({ path: domain.logical, domain: domain.domain, topics: topic ? [topic] : [], hits: 1 })
      else { known.hits++; if (topic && !known.topics.includes(topic)) known.topics.push(topic) }
    }
    return { status: found.length ? 'found' : 'not_found', files: found, ...(cut ? { note: TRUNCATED } : {}) }
  },
}

/**
 * Durable presentation for the conversation notice: the items a save, update or forget left in
 * (or removed from) memory. `exists` wrote nothing but still shows "已记住", since the item is in
 * memory; candidates and search results are not listed.
 */
function noticeOf(args, value) {
  const items = value.status === 'deleted' ? value.deleted : ['saved', 'exists', 'updated'].includes(value.status) ? [value.item] : []
  return { action: args.action, status: value.status, items: items.map(({ id, content }) => ({ id, content })) }
}

/**
 * `config.tool.readsPerTurn`: the most `read` calls one turn of a session may make (每轮记忆读取上限);
 * none by default. A read past it answers a notice instead of the file.
 */
export function apply(ctx, { home, tool = {} }) {
  const limit = tool.readsPerTurn, reads = new Map()
  // A turn starting gives its session a fresh count; a session that goes away drops its count.
  ctx.on('session/event', (session, event) => { if (event?.type === 'turn/start') reads.delete(session?.id) })
  ctx.on('session/disposed', session => reads.delete(session?.id), { global: true })
  ctx.tools.register({
    name: TOOL_NAME, description: DESCRIPTION, parameters: PARAMETERS,
    output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }], presentationMeta: noticeOf },
    async execute(args, exec) {
      const session = sessionOf(home, exec.agent)
      if (!session) throw new Error('本会话未启用长期记忆，不能读写记忆。')
      if (!args || typeof args !== 'object' || !ACTIONS.includes(args.action)) throw new Error('action 必须是 read、search、save、update 或 forget。')
      const counted = args.action === 'read' && Number.isInteger(limit)
      if (counted && (reads.get(session.id) ?? 0) >= limit) return { status: 'limited', message: `本轮已读取 ${limit} 次记忆，达到上限，请用已读到的内容完成任务。` }
      const result = ACTION[args.action](home, args, session)
      // Only a read that returned memory counts toward the limit.
      if (counted && result.status === 'read') reads.set(session.id, (reads.get(session.id) ?? 0) + 1)
      return result
    },
  }, { when: ({ agent }) => {
    // A throw here fails tool resolution for the whole step, not just this tool: hide it instead.
    // The raw error stays out of the log, as it can quote a damaged policy file.
    try { return !!sessionOf(home, agent) } catch {
      ctx.logger?.warn('记忆工具：读取会话记忆设置失败，本步骤不提供记忆工具。')
      return false
    }
  } })
}
