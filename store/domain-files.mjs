// The domain files (ADR-0007). Ticket 05: an active item's content lives only here; the table keeps
// it for disabled, pending and archived items. Every scope's active items are in
// `memory/<scope dir>/_inbox.md` in page order, expired ones included (reads leave those out, and
// consolidation archives them, which moves their content back into the table).
// Scope dirs: `account` for account-level items; `workspaces/<sha-256 of the workspace, 16 hex>`
// for a workspace's, so no workspace path becomes a directory name.
// A file is written to a temporary name and renamed over the old one, so a reader never sees half.
// A transaction that rewrites files first writes a journal (memory/.files-journal.json) with what the
// files held and a token it also writes to the table; a start that finds the journal keeps the new
// files if the token committed, else puts the old ones back (store/content-migration.mjs).
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative } from 'node:path'

export const INBOX = '_inbox.md'

/** The directory of `workspace`'s items (null: account-level), relative to `memory/`. */
export const scopeDir = workspace => workspace === null ? 'account'
  : join('workspaces', createHash('sha256').update(workspace).digest('hex').slice(0, 16))

// A line of content that starts with `#` would read as a heading; it is written as `\#`.
const escaped = content => content.replace(/^(\\*)#/gm, '$1\\#')
const unescaped = content => content.replace(/^(\\*)\\#/gm, '$1#')
// The metadata goes in an HTML comment as JSON; `>` is written > so the comment cannot end early.
const metadata = row => JSON.stringify({ workspace: row.workspace, expires_at: row.expires_at, is_core: !!row.is_core, legacy_type: row.legacy_type ?? null, origin: row.origin, source: row.source,
  created: row.created_at, updated: row.updated_at }).replace(/>/g, '\\u003e')

// Names go into one-line headings and front matter: line breaks would split them.
const line = text => String(text ?? '').replace(/\s+/g, ' ').trim()
const entryText = row => `\n### ${row.id} · ${row.type} · v${row.version} · ${row.status}\n<!-- ${metadata(row)} -->\n${escaped(row.content)}\n`

/** A domain file: front matter (`domain`, `keywords`, `topics`), then each `## topic` with its entries. `groups`: `[[topic, rows]]`. */
export function domainText({ name, keywords }, groups) {
  return `---\ndomain: ${line(name)}\nkeywords: ${line(keywords)}\ntopics: ${groups.map(([topic]) => line(topic)).join('、')}\n---\n`
    + groups.map(([topic, rows]) => `\n## ${line(topic)}\n` + rows.map(entryText).join('')).join('')
}

/** The inbox file of one scope's `rows` (its active rows not yet in a domain, with their content, in page order). */
export const inboxText = rows => domainText({ name: '新记忆', keywords: '待整理' }, [['新记忆', rows]])

/**
 * The entries of a domain file: `{ id, type, version, status, meta, content, topic }`. Read line by
 * line: `## ` starts a topic, `### ` an entry, whose next line is its metadata comment and whose
 * content runs to the next heading (content lines starting with `#` are written `\#`, so every
 * heading is the file's own); the blank line before each heading belongs to the layout, not the
 * content. Throws on a file it did not write.
 */
export function parseInbox(text, path = 'domain file') {
  const front = text.match(/^---\n(?:[a-z]+: .*\n)*---\n/)
  if (!front) throw new Error(`${path}: not a domain file this plugin wrote`)
  const lines = text.slice(front[0].length).split('\n'), entries = []
  let topic = null, current = null
  const close = () => {
    if (!current) return
    if (current.body.at(-1) === '') current.body.pop()
    const { body, ...entry } = current
    entries.push({ ...entry, content: unescaped(body.join('\n')) })
    current = null
  }
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i]
    if (text.startsWith('## ')) { close(); topic = text.slice(3).trim(); continue }
    if (text.startsWith('### ')) {
      close()
      const heading = text.match(/^### (\S+) · (\S+) · v(\d+) · (\S+)$/), note = lines[i + 1]?.match(/^<!-- (.*) -->$/)
      if (!heading || !note) throw new Error(`${path}: entry ${entries.length + 1} is not in the domain file format`)
      current = { id: heading[1], type: heading[2], version: Number(heading[3]), status: heading[4], meta: JSON.parse(note[1]), topic, body: [] }
      i++
      continue
    }
    if (current) current.body.push(text)
    else if (text !== '') throw new Error(`${path}: text outside an entry`)
  }
  close()
  return entries
}

// A domain's file holds at most this many characters; past it the domain is split at topic boundaries.
export const SPLIT = 4000
const domainKey = (workspace, slug) => `${workspace ?? ''}\0${slug}`

/**
 * The files of one scope from its active rows: `Map(file name -> text)`. Rows without a domain go to
 * the inbox; a domain's rows go to `<slug>.md`, by topic in order of their first item (rows without a
 * topic under “其他”), split into `<slug>-1.md`, `<slug>-2.md`… past SPLIT characters. `domains` maps
 * `domainKey(workspace, slug)` to `{ name, keywords }`.
 */
export function scopeFiles(rows, workspace, domains = new Map()) {
  const mine = rows.filter(row => row.workspace === workspace && row.status === 'active'), out = new Map()
  const inbox = mine.filter(row => !row.domain)
  if (inbox.length) out.set(INBOX, inboxText(inbox))
  for (const slug of [...new Set(mine.filter(row => row.domain).map(row => row.domain))]) {
    const meta = domains.get(domainKey(workspace, slug)) ?? { name: slug, keywords: '' }, topics = new Map()
    for (const row of mine.filter(row => row.domain === slug)) {
      const topic = row.topic || '其他'
      if (!topics.has(topic)) topics.set(topic, [])
      topics.get(topic).push(row)
    }
    const parts = [[]]
    for (const group of topics) {
      const size = domainText(meta, [...parts.at(-1), group]).length
      if (parts.at(-1).length && size > SPLIT) parts.push([group]); else parts.at(-1).push(group)
    }
    parts.forEach((groups, index) => out.set(parts.length > 1 ? `${slug}-${index + 1}.md` : `${slug}.md`,
      domainText(parts.length > 1 ? { ...meta, name: `${meta.name}（${index + 1}/${parts.length}）` } : meta, groups)))
  }
  return out
}
export { domainKey }

// Parsed files by path, checked against the file's identity on every read: a rewrite (by any process)
// renames a new file over the old one, so its inode changes. One entry per file, replaced when the
// file changes, so it holds only what the files hold now (a forgotten item's content goes with the
// next read of its file); mutated in place as a cache.
const parsed = new Map()
const identity = stat => `${stat.ino}:${stat.size}:${stat.mtimeNs}`
function entriesAt(path) {
  let stat
  try { stat = statSync(path, { bigint: true }) } catch (error) { if (error.code === 'ENOENT') { parsed.delete(path); return [] } throw error }
  const known = parsed.get(path)
  if (known?.identity === identity(stat)) return known.entries
  const entries = parseInbox(readFileSync(path, 'utf8'), path)
  parsed.set(path, { identity: identity(stat), entries })
  return entries
}

const markdown = dir => existsSync(dir) ? readdirSync(dir).filter(file => file.endsWith('.md')).map(file => join(dir, file)) : []
/** The domain files of `workspace`'s scope directory that exist now. */
export const scopePaths = (home, workspace) => markdown(join(home, 'memory', scopeDir(workspace)))

/** Every domain file below `memory/` of `home`. */
export function inboxPaths(home) {
  const base = join(home, 'memory'), workspaces = join(base, 'workspaces')
  return [...markdown(join(base, 'account')), ...(existsSync(workspaces) ? readdirSync(workspaces).flatMap(name => markdown(join(workspaces, name))) : [])]
}

/** The domain a filed entry is in, by its file name: `<slug>.md` or `<slug>-<n>.md`; null for the inbox. */
export const domainOfPath = path => basename(path) === INBOX ? null : basename(path, '.md').replace(/-\d+$/, '')

/** Every filed entry of `home`, by id, with the scope directory it is in. */
export function filedEntries(home) {
  const out = new Map()
  for (const path of inboxPaths(home)) for (const entry of entriesAt(path)) out.set(entry.id, { ...entry, path })
  return out
}

function writeAtomic(path, text) {
  const temporary = `${path}.${process.pid}.tmp`
  try {
    writeFileSync(temporary, text, { mode: 0o600 })
    renameSync(temporary, path)
  } catch (error) {
    // No partial copy of item content stays behind.
    rmSync(temporary, { force: true })
    throw error
  }
}

/** Every file the scopes of `workspaces` have now or will have from `rows`: what a journal must hold. */
export const touchedPaths = (home, rows, workspaces, domains) => [...new Set([...new Set(workspaces)].flatMap(workspace => [
  ...scopePaths(home, workspace), ...[...scopeFiles(rows, workspace, domains).keys()].map(file => join(home, 'memory', scopeDir(workspace), file))]))]

/**
 * Rewrite the files of each scope in `workspaces` (null: account-level) from `rows` (every item row
 * with its content) and `domains`: files the scope no longer has are removed. Returns what each file
 * held before (null: no file), for `restoreFiles`; throws when a file cannot be written.
 */
export function renderScopes(home, rows, workspaces, previous = new Map(), domains = new Map()) {
  for (const workspace of new Set(workspaces)) {
    const dir = join(home, 'memory', scopeDir(workspace)), wanted = scopeFiles(rows, workspace, domains)
    for (const path of new Set([...scopePaths(home, workspace), ...[...wanted.keys()].map(file => join(dir, file))])) {
      if (!previous.has(path)) previous.set(path, existsSync(path) ? readFileSync(path, 'utf8') : null)
    }
    for (const path of scopePaths(home, workspace)) if (!wanted.has(basename(path))) { rmSync(path, { force: true }); parsed.delete(path) }
    if (!wanted.size) continue
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    for (const [file, text] of wanted) writeAtomic(join(dir, file), text)
  }
  return previous
}

/** Put the files `renderScopes` rewrote back as they were. */
export function restoreFiles(previous) {
  const failures = []
  for (const [path, text] of previous) {
    parsed.delete(path)
    try {
      if (text === null) rmSync(path, { force: true })
      else if (!existsSync(path) || readFileSync(path, 'utf8') !== text) {
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
        writeAtomic(path, text)
      }
    } catch (error) { failures.push(error) }
  }
  if (failures.length) {
    const details = failures.map(error => error.stack ?? String(error)).join('\n')
    throw new AggregateError(failures, `Failed to restore domain files\n${details}`)
  }
}

const journalOf = home => join(home, 'memory', '.files-journal.json')

/** Before rewriting files: what each of `paths` holds now (null: no file), recorded with `token`. Returns the snapshot. */
export function writeJournal(home, token, paths) {
  const previous = new Map(paths.map(path => [path, existsSync(path) ? readFileSync(path, 'utf8') : null]))
  const base = join(home, 'memory')
  writeAtomic(journalOf(home), JSON.stringify({ token, files: Object.fromEntries([...previous].map(([path, text]) => [relative(base, path), text])) }))
  return previous
}

/** The journal of a transaction that may not have committed: `{ token, previous }`, or null. */
export function readJournal(home) {
  if (!existsSync(journalOf(home))) return null
  const { token, files } = JSON.parse(readFileSync(journalOf(home), 'utf8')), base = join(home, 'memory')
  return { token, previous: new Map(Object.entries(files).map(([path, text]) => [join(base, path), text])) }
}

export const removeJournal = home => rmSync(journalOf(home), { force: true })

/**
 * Every scope with an active item in `rows`, plus the account; a workspace directory with no active
 * item loses its domain files, and the directory itself goes only when nothing else is left in it.
 */
export function renderAll(home, rows, domains = new Map()) {
  const workspaces = new Set(rows.filter(row => row.status === 'active').map(row => row.workspace))
  renderScopes(home, rows, [null, ...workspaces], new Map(), domains)
  const base = join(home, 'memory', 'workspaces'), wanted = new Set([...workspaces].filter(Boolean).map(scopeDir))
  if (!existsSync(base)) return
  for (const name of readdirSync(base)) {
    if (wanted.has(join('workspaces', name))) continue
    for (const path of markdown(join(base, name))) { rmSync(path, { force: true }); parsed.delete(path) }
    try { rmdirSync(join(base, name)) } catch (error) { if (error.code !== 'ENOTEMPTY' && error.code !== 'ENOENT') throw error }
  }
}
