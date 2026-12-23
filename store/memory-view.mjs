// ADR-0006: what the model sees of long-term memory. The system prompt carries the core preferences
// and the memory index (one line per domain file: domain, item count, topics, path); the memory
// tool's `read` returns a domain file, or one of its topics, as the model reads it. Both show only
// what the session may see: account-level files and the session's own workspace's.
// Paths the model uses are logical: `account/<file>` and `workspace/<file>`.
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { parseInbox, scopeDir } from './domain-files.mjs'
import { workspaceKey } from './credential-keys.mjs'
import { database } from './db.mjs'

export const INDEX_BUDGET = 1200

// The `## topic` each entry of a file is under, by id. Content lines starting with `#` are written
// as `\#` (store/domain-files.mjs), so every heading line is the file's own.
function topicsById(text) {
  const out = new Map()
  let topic = null
  for (const line of text.split('\n')) {
    if (line.startsWith('## ')) topic = line.slice(3).trim()
    else if (line.startsWith('### ')) out.set(line.slice(4).split(' ')[0], topic)
  }
  return out
}

/**
 * The domain files of one scope directory with an unexpired item: `{ file, path, logical, domain,
 * topics, entries, text }`, entries unexpired only, each with its `topic`; most items first, the
 * inbox last.
 */
function domainFiles(home, workspace, logical, now) {
  const dir = join(home, 'memory', scopeDir(workspace))
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter(file => file.endsWith('.md')).map(file => {
    const path = join(dir, file), text = readFileSync(path, 'utf8'), under = topicsById(text)
    const head = Object.fromEntries([...text.matchAll(/^(domain|topics): (.*)$/gm)].slice(0, 2).map(match => [match[1], match[2]]))
    const entries = parseInbox(text, path).filter(entry => !entry.meta.expires_at || entry.meta.expires_at > now)
      .map(entry => ({ ...entry, topic: under.get(entry.id) ?? null }))
    return { file, path, logical: `${logical}/${file}`, domain: head.domain, topics: head.topics, entries, text }
  }).filter(domain => domain.entries.length)
    .sort((a, b) => (a.file === '_inbox.md') - (b.file === '_inbox.md') || b.entries.length - a.entries.length || (a.file < b.file ? -1 : 1))
}

/**
 * Every domain file a session in `workspace` (a workspace path as the session policy has it, or
 * null) may read, its workspace's first. The same files for the index, `read` and `search`.
 */
export function visibleFiles(home, workspace, now = new Date().toISOString()) {
  const key = workspace ? workspaceKey(database(home), workspace) : null
  return [...(key ? domainFiles(home, key, 'workspace', now) : []), ...domainFiles(home, null, 'account', now)]
}

const line = (domain, withTopics = true) => domain.file === '_inbox.md'
  ? `- 新记忆 · ${domain.entries.length} 条 → ${domain.logical}`
  : `- ${domain.domain} · ${domain.entries.length} 条${withTopics && domain.topics ? ` · 主题：${domain.topics}` : ''} → ${domain.logical}`

/**
 * The index's lines, grouped by scope, within INDEX_BUDGET characters: past it, topic names go first
 * (smallest domains first), then the smallest domains fold into one “其他领域” line. The folding
 * marks a local copy in place, one domain at a time, until the text fits.
 */
export function memoryIndex(files, budget = INDEX_BUDGET) {
  const shown = files.map(domain => ({ domain, topics: true, folded: false }))
  const render = () => {
    const out = []
    for (const [logical, title] of [['workspace', '## 当前工作区'], ['account', '## 账号级']]) {
      const mine = shown.filter(entry => entry.domain.logical.startsWith(logical + '/'))
      if (!mine.length) continue
      const folded = mine.filter(entry => entry.folded)
      out.push(title, ...mine.filter(entry => !entry.folded).map(entry => line(entry.domain, entry.topics)))
      if (folded.length) out.push(`- 其他领域 · ${folded.reduce((n, entry) => n + entry.domain.entries.length, 0)} 条，用 search 查`)
    }
    return out.join('\n')
  }
  const smallest = [...shown].filter(entry => entry.domain.file !== '_inbox.md').sort((a, b) => a.domain.entries.length - b.domain.entries.length)
  for (const entry of smallest) { if (render().length <= budget) break; entry.topics = false }
  for (const entry of smallest) { if (render().length <= budget) break; entry.folded = true }
  return { text: render(), shown }
}

export const indexText = (files, budget) => memoryIndex(files, budget).text

/**
 * One file as the model reads it, by logical path: the whole file, or with `topic` only that
 * `## topic` section; unexpired entries only, without the metadata comments (each entry keeps its
 * heading with id, type and version). Returns `{ path, domain, topic?, text, ids }`, or `{ error }`.
 */
export function readFile(files, path, topic) {
  const domain = files.find(entry => entry.logical === path)
  if (!domain) return { error: '路径不在当前会话的记忆索引中。', path }
  const keep = new Set(domain.entries.map(entry => entry.id))
  const sections = domain.text.split(/^(?=## )/m)
  const head = sections.shift().replace(/^---\n[\s\S]*?\n---\n*/, '')
  let parts = sections
  if (topic !== undefined) {
    const want = String(topic).trim()
    parts = sections.filter(section => section.split('\n')[0].slice(3).trim() === want)
    if (!parts.length) return { error: '该文件里没有这个主题。', path, topics: domain.topics ?? null }
  }
  const ids = [], text = parts.map(section => section.split(/^(?=### )/m).map((part, index) => {
    if (index === 0) return part
    const id = part.match(/^### (\S+)/)?.[1]
    if (!id || !keep.has(id)) return ''
    ids.push(id)
    // The metadata comment is the line right after the heading.
    return part.replace(/^(### [^\n]*\n)<!-- .* -->\n/, '$1')
  }).join('')).join('')
  return { path, domain: domain.domain, ...(topic !== undefined ? { topic: String(topic).trim() } : {}), text: (head + text).trim(), ids }
}

/** The domain file that holds item `id`, among `files`. */
export const fileOf = (files, id) => files.find(domain => domain.entries.some(entry => entry.id === id))

