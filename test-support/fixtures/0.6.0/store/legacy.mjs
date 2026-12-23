// First-version (#1) account files. They are read once into the store; after the import
// commits they are renamed to *.v1-backup (never deleted) and the generated memory/AGENTS.md
// is removed. While the import keeps failing they stay untouched and session policies
// are still read from them, so a session that had memory off stays off.
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { insertCompatItem, normalizeMemory } from './compat.mjs'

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
    ...(Number.isSafeInteger(policy.fromSeq) ? { fromSeq: policy.fromSeq } : {}), ...(policy.timeZone ? { timeZone: policy.timeZone } : {}) }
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
      return { memory: normalizeMemory(stored?.memory), revision: Number.isInteger(stored.revision) ? stored.revision : 0, updatedAt: stored.updatedAt ?? null }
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
  memory.blocked.forEach((text, position) => db.prepare('INSERT INTO blocked (position, text) VALUES (?, ?)').run(position, text))
  memory.items.forEach((item, position) => insertCompatItem(db, item, position, now))
  const policy = db.prepare('INSERT INTO session_policies (key, enabled, workspace, from_seq) VALUES (?, ?, ?, ?)')
  for (const [key, value] of policies) policy.run(key, value.enabled ? 1 : 0, value.workspace ?? null, value.fromSeq ?? null)
}

const unused = path => {
  if (!existsSync(path)) return path
  for (let index = 2; ; index++) {
    const candidate = path.replace(/(\.json)?$/, `.${index}$1`)
    if (!existsSync(candidate)) return candidate
  }
}

export function retireFirstVersion(home) {
  for (const [from, to] of BACKUPS) if (existsSync(join(home, from))) renameSync(join(home, from), unused(join(home, to)))
  rmSync(join(home, 'memory', 'AGENTS.md'), { force: true })
}
