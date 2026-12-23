import { createHmac } from 'node:crypto'
import { redactCredentialLiterals } from './credentials.mjs'

export const containsCredential = text => typeof text === 'string' && redactCredentialLiterals(text) !== text.trim()

function digest(db, text) {
  const { value } = db.prepare("SELECT value FROM meta WHERE key='blocked_hmac_key'").get()
  return createHmac('sha256', Buffer.from(value, 'hex')).update(text).digest('hex')
}
export const blockedTag = (db, content) => digest(db, redactCredentialLiterals(content))
export const matchesBlocked = (db, content) => !!db.prepare('SELECT 1 FROM blocked WHERE text = ?').get(blockedTag(db, content))
export const workspaceKey = (db, workspace) => containsCredential(workspace) ? 'private:' + digest(db, 'workspace\0' + workspace) : workspace
export const memoryId = (db, id) => containsCredential(id) ? 'item:' + digest(db, 'memory-id\0' + id) : id
/**
 * A memory item's `source` (the session id a conversation/auto item carries, or the first-version
 * `sourceId` an import brings in): an ordinary id passes through unchanged — forgetSession and
 * consolidation keep matching it exactly — and only a value that itself reads as a credential gets
 * the same stable, account-scoped key every other identifier does, instead of being redacted away
 * (which would blank it and sever the item's association with its source for good).
 */
export const sourceKey = (db, source) => containsCredential(source) ? 'source:' + digest(db, 'memory-source\0' + source) : source
