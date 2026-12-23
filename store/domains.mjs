// The domains consolidation sorts active items into (ADR-0006): one row per scope and slug with the
// name and keywords the index and the domain file headings show. Which domain and topic an item is
// in is on the item (memories.domain, memories.topic, through store/items.mjs). Scope is '' for
// account-level, else the workspace value items carry.
import { domainKey } from './domain-files.mjs'

const scopeOf = workspace => workspace ?? ''

/** Every domain, keyed as store/domain-files.mjs looks them up. */
export const readDomains = db => new Map(db.prepare('SELECT * FROM domains').all()
  .map(row => [domainKey(row.scope || null, row.slug), { name: row.name, keywords: row.keywords }]))

/** The domains of one scope: `[{ slug, name, keywords }]`, by slug. */
export const scopeDomains = (db, workspace) => db.prepare('SELECT slug, name, keywords FROM domains WHERE scope = ? ORDER BY slug').all(scopeOf(workspace))

/** Add or rename domain `slug` of a scope. */
export function saveDomain(db, workspace, { slug, name, keywords }) {
  db.prepare(`INSERT INTO domains (scope, slug, name, keywords) VALUES (?, ?, ?, ?)
    ON CONFLICT (scope, slug) DO UPDATE SET name = excluded.name, keywords = excluded.keywords`).run(scopeOf(workspace), slug, name, keywords)
}

/** Drop the domains no active item is in any more. */
export function dropEmptyDomains(db) {
  db.prepare(`DELETE FROM domains WHERE NOT EXISTS (SELECT 1 FROM memories m WHERE m.status = 'active' AND m.domain = domains.slug
    AND coalesce(m.workspace, '') = domains.scope)`).run()
}
