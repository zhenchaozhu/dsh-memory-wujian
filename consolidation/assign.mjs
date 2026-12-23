// The consolidation step that files new items (ADR-0006): per scope, the items still in its inbox
// go to the auxiliary model with the scope's domains and topics, and come back as operations: new or
// renamed domains, the domain and topic of each item, topics merged. The plugin checks the whole
// answer before applying any of it; an answer that breaks a rule leaves the items in the inbox.
import { redactCredentialLiterals } from '../store/credentials.mjs'
import { changeItemRow, itemRows, noteScopes } from '../store/items.mjs'
import { dropEmptyDomains, saveDomain, scopeDomains } from '../store/domains.mjs'

export const FILING = 'memory-filing'
// Lowercase words joined by '-'; never ending in '-<digits>', which names the parts of a split domain's file.
export const SLUG = /^[a-z0-9][a-z0-9-]{1,40}$/, PART = /-\d+$/
const NAME_LIMIT = 40, SMALL_TOPIC = 2, ECHO = 8

export const ASSIGN_SYSTEM = `你负责在后台整理用户的长期记忆的目录。模型以后先看到领域列表（每个领域列出它的主题），再按需读取领域文件里的记忆原文，所以目录要短、好导航。
本次给出：同一范围的现有领域和主题（名字、条数、关键词；只有一两条记忆的主题附上内容），以及一批还没归类的新记忆。把每条新记忆归入一个领域的一个主题。
- 领域：比主题大的一类事，例如“研发流程”“行政人事”“汇报与写作”“A 项目发布与运维”。领域要粗：账号级一般不超过 10 个，一个工作区一般 1 到 3 个。
- 主题：领域里同一类事的几条记忆，例如“周报与月报”“Git 提交规范”。一个主题通常收纳多条记忆。
- 现有领域和主题仍然合适就沿用它们的 slug 和名字，只往里归入；需要时新建领域或主题。只有一两条记忆的主题，如果和别的主题或新记忆是同一类事，用 merge 并进去。
- 只是共享“项目”“发布”“文档”这类常见词，不算同一类事。不同项目的记忆不要放进同一个领域。
- 名字和关键词只写层面上的词，不写日期、时间、版本号、数值、括号里的取值，也不照抄记忆原文。领域的 keywords 3 到 6 个，用顿号分隔。slug 用小写英文、数字和连字符。
只输出一个 JSON 对象，不要输出其他文字：
{ "domains": [ { "slug": "领域 slug", "name": "领域名", "keywords": "词1、词2、词3" } ],
  "assign": [ { "id": "<新记忆 id>", "domain": "领域 slug", "topic": "主题名" } ],
  "merge": [ { "domain": "领域 slug", "from": ["主题名", ...], "into": "主题名" } ] }
domains 只列新建或要改名、改关键词的领域；每条新记忆必须且只能出现在 assign 里一次。`

const line = (row, prefix = '') => `${prefix}[${row.id}] ${row.type} · ${redactCredentialLiterals(row.content).replace(/\s+/g, ' ')}`

/**
 * The request for one scope: its domains with their topics, then as many inbox items as fit in
 * `budget` bytes. Returns `{ input, taken, domains, topics }`, or null with no inbox item.
 */
export function assignRequest(db, workspace, { budget }) {
  const rows = itemRows(db).filter(row => row.status === 'active' && row.workspace === workspace)
  const inbox = rows.filter(row => !row.domain), filed = rows.filter(row => row.domain)
  if (!inbox.length) return null
  const domains = scopeDomains(db, workspace), topics = new Map()
  for (const row of filed) {
    const key = `${row.domain}\0${row.topic ?? '其他'}`
    if (!topics.has(key)) topics.set(key, { domain: row.domain, topic: row.topic ?? '其他', rows: [] })
    topics.get(key).rows.push(row)
  }
  const known = domains.map(domain => [`## 领域 slug=${domain.slug}｜${domain.name}｜关键词：${domain.keywords}`,
    ...[...topics.values()].filter(entry => entry.domain === domain.slug).map(entry => `- 主题 ${entry.topic}｜${entry.rows.length} 条`
      + (entry.rows.length <= SMALL_TOPIC ? '\n' + entry.rows.map(row => line(row, '    ')).join('\n') : ''))].join('\n')).join('\n')
  let input = `范围：${workspace ? '工作区（只在该工作区生效）' : '账号级（所有工作区可见）'}\n现有领域与主题：\n${known || '（还没有领域）'}\n\n新记忆：\n`
  const taken = []
  for (const row of inbox) {
    const next = line(row) + '\n'
    if (Buffer.byteLength(input + next, 'utf8') > budget && taken.length) break
    input += next
    taken.push(row)
  }
  return { input, taken, domains, topics: [...topics.values()] }
}

export const fail = reason => Object.assign(new Error(reason), { code: 'invalid_answer' })
// Navigation only: no numbers (only names like K8s or i18n, a digit between letters), no dates or
// times written out, no parentheses or line breaks, and no stretch of ECHO characters copied from an
// item (shorter words are the topic's own vocabulary, which items naturally share).
const WHEN = /周[一二三四五六日天]|[一二三四五六七八九十〇两]+[月日号点时]|[上下]午|凌晨|傍晚/
export function name(value, label, contents) {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  if (!text || text.length > NAME_LIMIT || /[()（）]/.test(text)) throw fail(`${label} 不合格`)
  if (text.split(/[\s、，,]+/).some(word => /\d/.test(word) && !/^[A-Za-z]+\d[A-Za-z]+$/.test(word)) || WHEN.test(text)) throw fail(`${label} 含具体取值`)
  if (text.length >= ECHO && contents.some(content => content.includes(text))) throw fail(`${label} 照抄了记忆原文`)
  return text
}
export function keywords(value, contents) {
  const words = String(value ?? '').split(/[、，,]/).map(word => word.trim()).filter(Boolean)
  if (words.length < 3 || words.length > 6) throw fail('领域关键词要 3 到 6 个')
  return words.map(word => name(word, '关键词', contents)).join('、')
}

/** The answer checked as a whole against the request: `{ domains, assign, merge }`; throws on any breach. */
export function parseAssign(text, { taken, domains, topics }) {
  let answer
  try { answer = JSON.parse(String(text).trim().replace(/^```(?:json)?\s*|\s*```$/g, '')) } catch { throw fail('不是 JSON') }
  if (!answer || typeof answer !== 'object') throw fail('不是对象')
  const contents = [...taken, ...topics.flatMap(entry => entry.rows)].map(row => row.content)
  const slugs = new Set(domains.map(domain => domain.slug)), saved = []
  for (const domain of answer.domains ?? []) {
    if (!SLUG.test(domain?.slug ?? '') || PART.test(domain.slug)) throw fail('领域 slug 不合格')
    saved.push({ slug: domain.slug, name: name(domain.name, '领域名', contents), keywords: keywords(domain.keywords, contents) })
    slugs.add(domain.slug)
  }
  const ids = new Set(taken.map(row => row.id)), seen = new Set(), assign = []
  for (const entry of answer.assign ?? []) {
    if (!ids.has(entry?.id) || seen.has(entry.id)) throw fail('assign 的 id 不在这批新记忆里或重复')
    if (!slugs.has(entry.domain)) throw fail('assign 指向不存在的领域')
    seen.add(entry.id)
    assign.push({ id: entry.id, domain: entry.domain, topic: name(entry.topic, '主题名', contents) })
  }
  if (seen.size !== ids.size) throw fail('有新记忆没有归入')
  const merge = (answer.merge ?? []).map(entry => {
    if (!slugs.has(entry?.domain) || !Array.isArray(entry.from) || !entry.from.length) throw fail('merge 不合格')
    const known = new Set(topics.filter(topic => topic.domain === entry.domain).map(topic => topic.topic))
    const from = entry.from.map(topic => String(topic ?? '').replace(/\s+/g, ' ').trim())
    if (from.some(topic => !known.has(topic))) throw fail('merge 引用了这个领域里没有的主题')
    return { domain: entry.domain, from, into: name(entry.into, '主题名', contents) }
  })
  return { domains: saved, assign, merge }
}

/**
 * Apply a checked answer for `workspace` in the caller's transaction: domains saved, topics merged,
 * each item filed if it is still in the inbox as it was sent. Returns the number of items filed.
 */
export function applyAssign(db, workspace, { domains, assign, merge }, taken) {
  for (const domain of domains) saveDomain(db, workspace, domain)
  for (const { domain, from, into } of merge) {
    for (const row of itemRows(db).filter(row => row.status === 'active' && row.workspace === workspace && row.domain === domain && from.includes(row.topic ?? '其他'))) {
      changeItemRow(db, row.id, { topic: into }, { when: { version: row.version } })
    }
  }
  const sent = new Map(taken.map(row => [row.id, row]))
  let filed = 0
  for (const { id, domain, topic } of assign) {
    filed += changeItemRow(db, id, { domain, topic }, { when: { version: sent.get(id).version, status: 'active', domain: null } })
  }
  dropEmptyDomains(db)
  noteScopes(db, [workspace])
  return filed
}
