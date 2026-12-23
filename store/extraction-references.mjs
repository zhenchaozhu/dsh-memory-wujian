import { database, transaction } from './db.mjs'
import { redactCredentialLiterals } from './credentials.mjs'
import { queryTerms, tokens } from './memory-index.mjs'

const KINDS = new Set(['path', 'command', 'api', 'error', 'source'])

export function saveReferenceHints(home, sessionId, workspace, references, at = new Date()) {
  if (!Array.isArray(references) || !references.length) return 0
  const db = database(home)
  return transaction(db, () => {
    const insert = db.prepare('INSERT INTO extraction_references (session_id, workspace, kind, value, why, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    let saved = 0
    for (const reference of references) {
      const value = typeof reference?.value === 'string' ? redactCredentialLiterals(reference.value).trim() : ''
      const why = typeof reference?.why === 'string' ? redactCredentialLiterals(reference.why).trim() : ''
      if (!KINDS.has(reference?.kind) || !value || !why) {
        throw Object.assign(new Error('提取参考线索结构不完整'), { code: 'INVALID_REFERENCE' })
      }
      insert.run(sessionId, workspace ?? null, reference.kind, value, why, at.toISOString())
      saved++
    }
    return saved
  })
}
export function referenceHints(home, { workspace = null, sessionIds = [], query = '', limit = 20, allWorkspaces = false } = {}) {
  const terms = queryTerms(query).flatMap(term => tokens(term))
  const ids = [...new Set(sessionIds.filter(Boolean))]
  const scopes = ['workspace IS NULL', 'workspace = ?']
  const parameters = [workspace]
  if (ids.length && workspace === null) {
    scopes.push(`session_id IN (${ids.map(() => '?').join(', ')})`)
    parameters.push(...ids)
  }
  const rows = database(home).prepare(`SELECT kind, value, why, workspace, created_at AS createdAt FROM extraction_references
    WHERE (${allWorkspaces ? '1' : scopes.join(' OR ')}) ORDER BY id DESC LIMIT ?`).all(...(allWorkspaces ? [] : parameters), Math.max(limit * 4, limit))
  return rows.filter(row => !terms.length || terms.some(term => tokens(row.value).includes(term))).slice(0, limit)
}
