// First-version (#1) account files. They are read once into the store; after the import
// commits they are renamed to *.v1-backup (never deleted) and the generated memory/AGENTS.md
// is removed. While the import keeps failing they stay untouched and session policies
// are still read from them, so a session that had memory off stays off.
import { blockedTag, memoryId, sourceKey, workspaceKey } from './credential-keys.mjs'
import { redactCredentialLiterals } from './credentials.mjs'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, lstatSync } from 'node:fs'
import { publishRetirement } from './retirement.mjs'
import { join, dirname, basename, relative } from 'node:path'
import { validTime, validDay, validTimeZone } from './legacy-time.mjs'
import { insertCompatItem, normalizeMemory, today } from './compat.mjs'

const SOURCES = ['memory/entries.json', 'product/memory.json']
const POLICIES = 'memory/session-policies'
const BACKUPS = [['memory/entries.json', 'memory/entries.v1-backup.json'], ['product/memory.json', 'product/memory.v1-backup.json'],
  [POLICIES, 'memory/session-policies.v1-backup']]
export const policyKey = sessionId => createHash('sha256').update(sessionId).digest('hex')

function optionalText(path) {
  try { return readFileSync(path, 'utf8') } catch (error) { if (error.code === 'ENOENT') return undefined; throw error }
}

/** A stored first-version policy with the same shape the store returns. */
export function policyShape(policy) {
  if (typeof policy?.enabled !== 'boolean') throw new Error('会话记忆设置无效')
  return { enabled: policy.enabled, ...(policy.workspace ? { workspace: policy.workspace } : {}),
    ...(Number.isSafeInteger(policy.fromSeq) ? { fromSeq: policy.fromSeq } : {}), ...(validTimeZone(policy.timeZone) ? { timeZone: policy.timeZone } : {}) }
}

export function legacyPolicy(home, sessionId) {
  const text = optionalText(join(home, POLICIES, policyKey(sessionId) + '.json'))
  return text === undefined ? undefined : policyShape(JSON.parse(text))
}

/**
 * A failure the import words itself: fixed text naming a file relative to the account home, so the
 * status description can show it as it is (store/db.mjs). Any other error may carry account paths.
 */
export const importReason = (message, cause) => Object.assign(new Error(message, cause ? { cause } : undefined), { importReason: true })

// entries.json wins over the older product/memory.json; a damaged winner fails the import
// instead of falling back, so nothing the user has not seen replaces their data.
function firstVersionMemory(home) {
  for (const file of SOURCES) {
    let text
    // The code only: a file system message names the absolute path.
    try { text = optionalText(join(home, file)) } catch (error) { throw importReason(`${file} 无法读取（${error.code ?? error.name}）`, error) }
    if (text === undefined) continue
    let stored
    // Fixed wording: V8's parse error quotes the file's own text, which is the user's memory.
    try { stored = JSON.parse(text) } catch { throw importReason(`${file} 不是合法 JSON`) }
    try {
      return { memory: normalizeMemory(stored?.memory), revision: Number.isInteger(stored.revision) ? stored.revision : 0, updatedAt: validTime(stored.updatedAt) }
    } catch (error) { throw importReason(`${file} 内容无效（${error.status ? error.message : '格式不正确'}）`) }
  }
  return { memory: normalizeMemory({}), revision: 0, updatedAt: null }
}

function firstVersionPolicies(home) {
  let names
  try { names = readdirSync(join(home, POLICIES)) } catch (error) { if (error.code === 'ENOENT') return []; throw error }
  return names.filter(name => /^[0-9a-f]{64}\.json$/.test(name)).map(name => {
    try { return [name.slice(0, 64), policyShape(JSON.parse(readFileSync(join(home, POLICIES, name), 'utf8')))] }
    catch { throw importReason(`${POLICIES}/${name} 无法解析`) }
  })
}

/** Runs inside the caller's transaction; any throw rolls the whole import back. */
export function importFirstVersion(db, home) {
  const { memory, revision, updatedAt } = firstVersionMemory(home)
  const policies = firstVersionPolicies(home), now = new Date().toISOString()
  db.prepare('INSERT INTO settings (id, enabled, mode, revision, updated_at) VALUES (1, ?, ?, ?, ?)').run(memory.enabled ? 1 : 0, memory.mode, revision, updatedAt)
  memory.blocked.forEach((text, position) => db.prepare('INSERT INTO blocked (position, text) VALUES (?, ?)').run(position, blockedTag(db, text)))
  memory.items.forEach((item, position) => {
    cleanItem(db, item)
    if (item.text) insertCompatItem(db, item, position, now)
  })
  const policy = db.prepare('INSERT INTO session_policies (key, enabled, workspace, from_seq, time_zone) VALUES (?, ?, ?, ?, ?)')
  for (const [key, value] of policies) policy.run(key, value.enabled ? 1 : 0, workspaceKey(db, value.workspace) ?? null, value.fromSeq ?? null, value.timeZone ?? null)
}

const unused = path => {
  if (!existsSync(path)) return path
  for (let index = 2; ; index++) {
    const candidate = path.replace(/(\.json)?$/, `.${index}$1`)
    if (!existsSync(candidate)) return candidate
  }
}

function cleanItem(db, item) {
  if (!item || typeof item !== 'object') return
  if ('updated' in item && !validDay(item.updated)) item.updated = today()
  if (item.id) item.id = memoryId(db, item.id)
  if (item.workspace) item.workspace = workspaceKey(db, item.workspace)
  // sourceId becomes memories.source (insertCompatItem): the same stable, account-scoped key
  // every other identifier gets, so a credential-shaped sourceId keeps its association with the
  // item instead of being blanked by text redaction. source and project are display text only.
  if (typeof item.sourceId === 'string') item.sourceId = sourceKey(db, item.sourceId)
  for (const key of ['text', 'project', 'source']) {
    if (typeof item[key] === 'string') item[key] = redactCredentialLiterals(item[key])
  }
}

function hasResidualCredential(value) {
  const changed = text => redactCredentialLiterals(text) !== text.trim()
  if (typeof value === 'string') return changed(value)
  if (!value || typeof value !== 'object') return false
  return Object.entries(value).some(([key, field]) => changed(key) || hasResidualCredential(field) ||
    (field != null && typeof field !== 'object' && changed(`${key}=literal`) && changed(`${key}=${JSON.stringify(field)}`)))
}

export function retireFirstVersion(db, home) {
  const replacements = [], renames = []
  function inspect(file, policy) {
    const path = join(home, file)
    if (!lstatSync(path).isFile()) throw new Error('旧记忆备份不是普通文件')
    let doc
    const bytes = readFileSync(path)
    let text
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
    catch { throw importReason('旧记忆文件编码无法确认，保留原件，等待处理') }
    try { doc = JSON.parse(text) } catch {
      // The importer has already validated every required input. At retirement
      // these bytes are only a backup, never an input to SQLite.
      if (!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\\]/.test(text) && redactCredentialLiterals(text) === text.trim()) return
      throw importReason('旧记忆文件无法安全处理，保留原件，等待处理')
    }
    const before = JSON.stringify(doc)
    if (policy && doc?.workspace) doc.workspace = workspaceKey(db, doc.workspace)
    if (policy && doc && Object.hasOwn(doc, 'timeZone') && !validTimeZone(doc.timeZone)) delete doc.timeZone
    if (doc && Object.hasOwn(doc, 'updatedAt')) doc.updatedAt = validTime(doc.updatedAt)
    if (!policy && doc?.memory) {
      if (Array.isArray(doc.memory.blocked)) doc.memory.blocked = doc.memory.blocked.map(redactCredentialLiterals).filter(Boolean)
      if (Array.isArray(doc.memory.items)) doc.memory.items = doc.memory.items.filter(item => {
        cleanItem(db, item)
        return typeof item?.text !== 'string' || !!item.text
      })
    }
    const after = JSON.stringify(doc)
    // Unrecognized JSON layouts can also carry recognizable literals. Do not
    // rewrite opaque data when the authorized field cleanup cannot handle it.
    if (hasResidualCredential(doc)) throw importReason('旧记忆备份仍含可识别凭据，保留原件，等待处理')
    if (after !== before) replacements.push([file, after])
  }
  function inspectPolicies(dir) {
    if (!lstatSync(join(home, dir)).isDirectory()) throw new Error('会话设置备份不是目录')
    for (const name of readdirSync(join(home, dir))) if (/^[0-9a-f]{64}\.json$/.test(name)) inspect(join(dir, name), true)
  }
  for (const [from, to] of BACKUPS) {
    const parent = dirname(from), dir = join(home, parent)
    if (!existsSync(dir)) continue
    const pattern = from === POLICIES ? /^session-policies\.v1-backup(?:\.\d+)?$/ :
      new RegExp('^' + basename(from, '.json') + '\\.v1-backup(?:\\.\\d+)?\\.json$')
    for (const name of readdirSync(dir)) if (pattern.test(name) || name === basename(from)) {
      const file = join(parent, name)
      if (from === POLICIES) inspectPolicies(file); else inspect(file, false)
    }
    if (existsSync(join(home, from))) renames.push([from, relative(home, unused(join(home, to)))])
  }
  const agents = join(home, 'memory/AGENTS.md')
  if (existsSync(agents) && !lstatSync(agents).isFile()) throw new Error('旧记忆文档不是普通文件')
  publishRetirement(db, home, replacements, renames, existsSync(agents))
}
