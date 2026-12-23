// Per-session memory policy, keyed by sha256(sessionId). Synchronous on purpose: the
// schedule plugin in the same Host process calls these while it decides a dispatch.
import { validTimeZone } from './legacy-time.mjs'
import { workspaceKey } from './credential-keys.mjs'
import { database, openStore } from './db.mjs'
import { legacyPolicy, policyKey, policyShape } from './legacy.mjs'

export function storedPolicy(home, sessionId) {
  const { db, policies, recoveryPending } = openStore(home)
  // A failed first import normally restored its policy files. If recovery itself is blocked,
  // absence of a file cannot authorize memory. A committed database takes precedence.
  if (!db && !policies) return legacyPolicy(home, sessionId) ?? (recoveryPending ? { enabled: false } : undefined)
  const key = policyKey(sessionId)
  const row = policies ? policies.get(key) : db.prepare('SELECT enabled, workspace, from_seq, time_zone FROM session_policies WHERE key = ?').get(key)
  return row && policyShape({ enabled: !!row.enabled, workspace: row.workspace, fromSeq: row.from_seq, timeZone: row.time_zone })
}

export function readPolicy(home, sessionId) {
  return storedPolicy(home, sessionId) ?? { enabled: true }
}

/** The workspace every memory entry point scopes a session to: its policy's, else its header's. */
export const sessionWorkspace = (policy, session, home) => {
  const workspace = policy?.workspace ?? session?.header?.cwd ?? null
  return home ? workspaceKey(database(home), workspace) : workspace
}

/** Whether long-term memory is switched on for the account (the settings page's master switch). Store open only. */
export const memorySwitchedOn = home => !!database(home).prepare('SELECT enabled FROM settings WHERE id = 1').get()?.enabled

export { validTimeZone } from './legacy-time.mjs'

/** `fromSeq` and `timeZone` keep their stored values when left undefined. */
export function writePolicy(home, sessionId, enabled, workspace, fromSeq = storedPolicy(home, sessionId)?.fromSeq,
  timeZone = storedPolicy(home, sessionId)?.timeZone) {
  if (typeof enabled !== 'boolean') throw new TypeError('enabled 必须为布尔值')
  const db = database(home)
  db.prepare(`INSERT INTO session_policies (key, enabled, workspace, from_seq, time_zone) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (key) DO UPDATE SET enabled = excluded.enabled, workspace = excluded.workspace, from_seq = excluded.from_seq,
    time_zone = excluded.time_zone`)
    .run(policyKey(sessionId), enabled ? 1 : 0, workspaceKey(db, workspace) || null, Number.isSafeInteger(fromSeq) ? fromSeq : null,
      validTimeZone(timeZone) ? timeZone : null)
  return { enabled }
}
