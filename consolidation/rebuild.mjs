// The periodic rebuild of a scope's directory (定期重排, ADR-0006): filing one batch at a time leaves
// small topics behind, so after every REBUILD_EVERY filings of a scope, the next run asks the
// auxiliary model for the scope's whole directory again. The model sees the domains and topics, each
// topic as a T number with its count and a sample or two, never every item: a scope's items do not fit
// one request, nor would an answer naming each of them. It answers the domains and where each topic
// goes (merged, renamed, moved to another domain); the items move with their topic, nothing else of
// them changes. A topic is not split. The answer is checked as a whole; one that breaks a rule leaves
// the directory as it was and the count as it is, so the next run tries again.
import { redactCredentialLiterals } from '../store/credentials.mjs'
import { changeItemRow, itemRows, noteScopes } from '../store/items.mjs'
import { dropEmptyDomains, saveDomain, scopeDomains } from '../store/domains.mjs'
import { PART, SLUG, fail, keywords, name } from './assign.mjs'

export const REBUILD = 'memory-rebuild'
export const REBUILD_EVERY = 5
const SAMPLES = 2, SAMPLE_CHARS = 60

export const REBUILD_SYSTEM = `你负责在后台定期重排用户长期记忆的目录。模型以后先看到领域列表（每个领域列出它的主题），再按需读取领域文件里的记忆原文，所以目录要短、好导航。
记忆是一批一批归入的，久了会留下很多只有一两条的碎主题。本次给出同一范围的全部领域和主题：每个主题有编号（T1、T2…）、条数，并附一两条样例。给出整理后的完整目录。
- 领域：比主题大的一类事，例如“研发流程”“行政人事”“汇报与写作”。领域要粗：账号级一般不超过 10 个，一个工作区一般 1 到 3 个。
- 主题：领域里同一类事的几条记忆。同一类事的碎主题合并成一个；主题可以换到更合适的领域。
- 现有领域和主题仍然合适就沿用原来的 slug 和名字，不要为了改而改。
- 只是共享“项目”“发布”“文档”这类常见词，不算同一类事。不同项目的记忆不要放进同一个领域。
- 名字和关键词只写层面上的词，不写日期、时间、版本号、数值、括号里的取值，也不照抄记忆原文。领域的 keywords 3 到 6 个，用顿号分隔。slug 用小写英文、数字和连字符。
只输出一个 JSON 对象，不要输出其他文字：
{ "domains": [ { "slug": "领域 slug", "name": "领域名", "keywords": "词1、词2、词3" } ],
  "topics": [ { "from": ["T1", "T3"], "domain": "领域 slug", "topic": "主题名" } ] }
domains 列出整理后的全部领域；每个现有主题编号必须且只能出现在一个 from 里。`

const metaKey = workspace => `filings_since_rebuild:${workspace ?? ''}`
const count = (db, workspace) => Number(db.prepare('SELECT value FROM meta WHERE key = ?').get(metaKey(workspace))?.value ?? 0)
const setCount = (db, workspace, value) => db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
  .run(metaKey(workspace), String(value))

/** One more filing of `workspace` applied; the caller holds the transaction. */
export const noteFiling = (db, workspace) => setCount(db, workspace, count(db, workspace) + 1)
/** The scopes filed REBUILD_EVERY times since their last rebuild, account level first. */
export const dueScopes = db => [...new Set(itemRows(db).filter(row => row.status === 'active' && row.domain).map(row => row.workspace))]
  .filter(workspace => count(db, workspace) >= REBUILD_EVERY).sort((a, b) => (a ?? '') < (b ?? '') ? -1 : 1)
/** The count of `workspace` starts again; the caller holds the transaction. */
export const resetFilings = (db, workspace) => setCount(db, workspace, 0)

const sample = row => '    · ' + [...redactCredentialLiterals(row.content).replace(/\s+/g, ' ')].slice(0, SAMPLE_CHARS).join('')

/**
 * The request for one scope: `{ input, refs, domains }`, `refs` mapping each T number to
 * `{ domain, topic, rows }`. Fewer samples when it would not fit `budget` bytes; null with no filed
 * item, or when even the names alone do not fit.
 */
export function rebuildRequest(db, workspace, { budget }) {
  const rows = itemRows(db).filter(row => row.status === 'active' && row.workspace === workspace && row.domain)
  if (!rows.length) return null
  const domains = scopeDomains(db, workspace), refs = new Map(), byTopic = new Map()
  for (const row of rows) {
    const key = `${row.domain}\0${row.topic ?? '其他'}`
    if (!byTopic.has(key)) byTopic.set(key, { domain: row.domain, topic: row.topic ?? '其他', rows: [] })
    byTopic.get(key).rows.push(row)
  }
  for (const entry of byTopic.values()) refs.set(`T${refs.size + 1}`, entry)
  const known = new Set(domains.map(domain => domain.slug))
  const listed = [...domains, ...[...new Set(rows.map(row => row.domain))].filter(slug => !known.has(slug)).map(slug => ({ slug, name: slug, keywords: '' }))]
  for (let samples = SAMPLES; samples >= 0; samples--) {
    const text = listed.map(domain => [`## 领域 slug=${domain.slug}｜${domain.name}｜关键词：${domain.keywords || '（无）'}`,
      ...[...refs].filter(([, entry]) => entry.domain === domain.slug).map(([ref, entry]) => [`- ${ref} ${entry.topic}｜${entry.rows.length} 条`,
        ...entry.rows.slice(0, samples).map(sample)].join('\n'))].join('\n')).join('\n')
    const input = `范围：${workspace ? '工作区（只在该工作区生效）' : '账号级（所有工作区可见）'}\n现有领域与主题：\n${text}\n`
    if (Buffer.byteLength(input, 'utf8') <= budget) return { input, refs, domains: listed }
  }
  return null
}

/** The answer checked as a whole against the request: `{ domains, topics }`; throws on any breach. */
export function parseRebuild(text, { refs }) {
  let answer
  try { answer = JSON.parse(String(text).trim().replace(/^```(?:json)?\s*|\s*```$/g, '')) } catch { throw fail('不是 JSON') }
  if (!answer || typeof answer !== 'object' || !Array.isArray(answer.domains) || !Array.isArray(answer.topics)) throw fail('不是 { domains, topics }')
  const contents = [...refs.values()].flatMap(entry => entry.rows.map(row => row.content)), slugs = new Set(), domains = []
  for (const domain of answer.domains) {
    if (!SLUG.test(domain?.slug ?? '') || PART.test(domain.slug) || slugs.has(domain.slug)) throw fail('领域 slug 不合格或重复')
    domains.push({ slug: domain.slug, name: name(domain.name, '领域名', contents), keywords: keywords(domain.keywords, contents) })
    slugs.add(domain.slug)
  }
  const seen = new Set(), targets = new Set(), topics = []
  for (const entry of answer.topics) {
    if (!Array.isArray(entry?.from) || !entry.from.length) throw fail('topics 的 from 不合格')
    for (const ref of entry.from) {
      if (!refs.has(ref) || seen.has(ref)) throw fail('from 里的主题编号不存在或重复')
      seen.add(ref)
    }
    if (!slugs.has(entry.domain)) throw fail('topics 指向没列出的领域')
    const topic = name(entry.topic, '主题名', contents), target = `${entry.domain}\0${topic}`
    if (targets.has(target)) throw fail('同一个主题出现了两次')
    targets.add(target)
    topics.push({ from: entry.from, domain: entry.domain, topic })
  }
  if (seen.size !== refs.size) throw fail('有主题没有列出')
  return { domains, topics }
}

/**
 * Apply a checked answer for `workspace` in the caller's transaction: domains saved, each item moved
 * with its topic if it is still as it was sent, emptied domains dropped, the count started again.
 * Returns what changed: `{ domains: { added, merged, renamed }, topics: { merged, renamed } }`.
 */
export function applyRebuild(db, workspace, { domains, topics }, { refs, domains: before }) {
  for (const domain of domains) saveDomain(db, workspace, domain)
  for (const { from, domain, topic } of topics) {
    for (const ref of from) {
      for (const row of refs.get(ref).rows) changeItemRow(db, row.id, { domain, topic }, { when: { version: row.version, status: 'active' } })
    }
  }
  dropEmptyDomains(db)
  noteScopes(db, [workspace])
  resetFilings(db, workspace)
  return changes(before, domains, topics, refs)
}

// Counted from the answer (an item edited meanwhile stays where it was). A domain the topics of several old domains went to merges all but one of
// them. A new slug takes over (is a rename of) the first of its old domains that no longer exists,
// else it is added; a kept slug with another name is renamed. A topic from several is a merge of all
// but one; from one, renamed when its name changed.
function changes(before, domains, topics, refs) {
  const names = new Map(before.map(domain => [domain.slug, domain.name])), sources = new Map()
  for (const { from, domain } of topics) for (const ref of from) sources.set(domain, (sources.get(domain) ?? new Set()).add(refs.get(ref).domain))
  const result = { domains: { added: 0, merged: 0, renamed: 0 }, topics: { merged: 0, renamed: 0 } }
  // An old domain merged into a kept one is not also renamed into a new one.
  const taken = new Set(domains.filter(domain => names.has(domain.slug) && sources.has(domain.slug)).flatMap(domain => [...sources.get(domain.slug)]))
  for (const domain of domains.filter(domain => sources.has(domain.slug))) {
    const from = [...sources.get(domain.slug)]
    result.domains.merged += from.length - 1
    if (names.has(domain.slug)) { if (names.get(domain.slug) !== domain.name) result.domains.renamed++; continue }
    const old = from.find(slug => !sources.has(slug) && !taken.has(slug))
    if (old) { taken.add(old); result.domains.renamed++ } else result.domains.added++
  }
  for (const { from, topic } of topics) {
    if (from.length > 1) result.topics.merged += from.length - 1
    else if (refs.get(from[0]).topic !== topic) result.topics.renamed++
  }
  return result
}
