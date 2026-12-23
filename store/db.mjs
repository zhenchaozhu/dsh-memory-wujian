// One SQLite store per account home (node:sqlite, WAL) at memory/memory.db. Opening it
// imports the first-version files and indexes the memory items once, in one transaction;
// until that succeeds the store is unavailable and the reason is kept for the status description.
import { recoverRetirement } from './retirement.mjs'
import { upgradeCredentials, finishCredentialUpgrade } from './credential-upgrade.mjs'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { importFirstVersion, retireFirstVersion } from './legacy.mjs'
import { problem } from './compat.mjs'
import { dropFullTextIndex } from './memory-index.mjs'
import { dropVectorStore } from './vector-retired.mjs'
import { backupOnce, settleContent, settleJournal } from './content-migration.mjs'
import { ARCHIVE, widenArchiveReasons } from './archive-schema.mjs'

// 7: memory_vectors and vector_usage, created on the next start.
// 8: those two tables and the vector settings dropped again (ADR-0005, store/vector-retired.mjs).
// 9: the full-text index (memory_search and its triggers) dropped; search scores in memory (ADR-0007).
// 10: explicit memory scope and core-preference fields replace implicit type-based behavior.
// 11: old type values are retained only in legacy_type for compatibility with old exports/files.
export const SCHEMA_VERSION = 11

// Memory consolidation (schema 6). archive: store/archive-schema.mjs. consolidation_runs:
// one row per run, with the archive count of each reason, the items filed, the items deleted past retention and the four usage parts of its requests; `watermark`
// is the latest item update the run saw at its start (the new-item threshold counts from it).
const CONSOLIDATION = `CREATE TABLE IF NOT EXISTS consolidation_runs (id INTEGER PRIMARY KEY AUTOINCREMENT,
  trigger TEXT NOT NULL CHECK (trigger IN ('manual', 'idle', 'threshold', 'schedule')),
  status TEXT NOT NULL CHECK (status IN ('running', 'done', 'paused', 'failed', 'skipped')),
  started_at TEXT NOT NULL, ended_at TEXT, watermark TEXT, checked INTEGER NOT NULL DEFAULT 0,
  exact INTEGER NOT NULL DEFAULT 0, expired INTEGER NOT NULL DEFAULT 0, similarity INTEGER NOT NULL DEFAULT 0, llm INTEGER NOT NULL DEFAULT 0,
  purged INTEGER NOT NULL DEFAULT 0, prompt_tokens_no_cache INTEGER NOT NULL DEFAULT 0, prompt_tokens_cached INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0, reasoning_tokens INTEGER NOT NULL DEFAULT 0, error TEXT);
${ARCHIVE}`

// status over_limit (schema 5): an extraction not sent because the day's auxiliary usage was over the limit.
const EXTRACTION_LOG = `CREATE TABLE IF NOT EXISTS extraction_log (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, at TEXT NOT NULL,
  from_seq INTEGER NOT NULL, to_seq INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('done', 'failed', 'skipped', 'over_limit')),
  attempt INTEGER NOT NULL, provider TEXT, model TEXT, input_bytes INTEGER, operations INTEGER, error TEXT, usage_id INTEGER);
CREATE INDEX IF NOT EXISTS extraction_log_session ON extraction_log (session_id, id);`

const EXTRACTION_REFERENCES = `CREATE TABLE IF NOT EXISTS extraction_references (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
  workspace TEXT, kind TEXT NOT NULL, value TEXT NOT NULL, why TEXT NOT NULL, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS extraction_references_scope ON extraction_references (workspace, id);`

// category, source_label, updated_day and edited_by_user only serve the first-version
// whole-document interface (removed with ticket 10); legacy_label is its project tag.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK (id = 1), enabled INTEGER NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('auto', 'explicit')), revision INTEGER NOT NULL, updated_at TEXT);
CREATE TABLE IF NOT EXISTS blocked (position INTEGER PRIMARY KEY, text TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY, content TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('user', 'feedback', 'project', 'reference')),
  legacy_type TEXT,
  durability TEXT NOT NULL CHECK (durability IN ('permanent', 'temporary')), expires_at TEXT, workspace TEXT,
  scope TEXT NOT NULL DEFAULT 'account' CHECK (scope IN ('account', 'workspace')),
  is_core INTEGER NOT NULL DEFAULT 0,
  origin TEXT NOT NULL CHECK (origin IN ('manual', 'conversation', 'auto', 'import', 'consolidated')), source TEXT,
  status TEXT NOT NULL CHECK (status IN ('active', 'disabled', 'pending', 'archived')),
  pinned INTEGER NOT NULL, version INTEGER NOT NULL, legacy_label TEXT,
  use_count INTEGER NOT NULL DEFAULT 0, last_used_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  position INTEGER NOT NULL, category TEXT NOT NULL, source_label TEXT NOT NULL, updated_day TEXT NOT NULL,
  edited_by_user INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS session_policies (key TEXT PRIMARY KEY, enabled INTEGER NOT NULL, workspace TEXT, from_seq INTEGER, time_zone TEXT);
CREATE TABLE IF NOT EXISTS extraction_cursors (session_id TEXT PRIMARY KEY, next_seq INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);
${EXTRACTION_LOG}
${EXTRACTION_REFERENCES}
CREATE TABLE IF NOT EXISTS aux_usage (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, day TEXT NOT NULL, kind TEXT NOT NULL,
  session_id TEXT, prompt_tokens_no_cache INTEGER NOT NULL, prompt_tokens_cached INTEGER NOT NULL,
  completion_tokens INTEGER NOT NULL, reasoning_tokens INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS aux_usage_day ON aux_usage (day);
CREATE TABLE IF NOT EXISTS local_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS domains (scope TEXT NOT NULL, slug TEXT NOT NULL, name TEXT NOT NULL, keywords TEXT NOT NULL,
  PRIMARY KEY (scope, slug));
${CONSOLIDATION}
`

// An extraction log from before schema 5 cannot take the over_limit status (a CHECK is fixed at
// creation): it is rebuilt once, with its rows and its index, when the stored schema_version is
// below 5. A new store (no schema_version yet) was just created at the current schema.
const COPIED = 'id, session_id, at, from_seq, to_seq, status, attempt, provider, model, input_bytes, operations, error'
function widenExtractionLog(db) {
  const stored = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value
  if (stored === undefined || Number(stored) >= 5) return
  db.exec(`ALTER TABLE extraction_log RENAME TO extraction_log_v4; DROP INDEX IF EXISTS extraction_log_session; ${EXTRACTION_LOG}
    INSERT INTO extraction_log (${COPIED}) SELECT ${COPIED} FROM extraction_log_v4; DROP TABLE extraction_log_v4;`)
}

// Columns added after a store was first created; each is added once on the next start.
// memories.pending_of: the pinned item a pending (待确认) item would replace.
// session_policies.time_zone: the workbench's IANA time zone, for send times in extraction.
// extraction_cursors.postponed_day / postponed_route: the account day a session's extraction was last
// postponed over the daily limit, and the route it had, so a later day picks it up even once it is closed.
// memories.consolidated_at (schema 6): when consolidation's model last judged the item as a candidate;
// an item updated after it (or never judged) is new to the model steps.
// consolidation_runs.purged: the archived items a run deleted once their retention ended (consolidation/purge.mjs).
// memories.domain / memories.topic: the domain (its slug in `domains`) and topic consolidation put an
// active item in (ADR-0006); null while it is in its scope's inbox.
// consolidation_runs.filed: the inbox items a run filed into domains (consolidation/assign.mjs).
// consolidation_runs.unused / overflow: the items a run archived as unused or past the cap (ADR-0008).
// consolidation_runs.rebuild: a run's directory rebuilds (consolidation/rebuild.mjs), JSON, null without one.
const COLUMNS = [['memories', 'pending_of', 'TEXT'], ['session_policies', 'time_zone', 'TEXT'],
  ['extraction_cursors', 'postponed_day', 'TEXT'], ['extraction_cursors', 'postponed_route', 'TEXT'], ['memories', 'consolidated_at', 'TEXT'],
  ['consolidation_runs', 'purged', 'INTEGER NOT NULL DEFAULT 0'], ['memories', 'domain', 'TEXT'], ['memories', 'topic', 'TEXT'],
  ['consolidation_runs', 'filed', 'INTEGER NOT NULL DEFAULT 0'], ['consolidation_runs', 'unused', 'INTEGER NOT NULL DEFAULT 0'],
  ['consolidation_runs', 'overflow', 'INTEGER NOT NULL DEFAULT 0'], ['consolidation_runs', 'rebuild', 'TEXT'],
  ['memories', 'scope', "TEXT NOT NULL DEFAULT 'account'"], ['memories', 'is_core', 'INTEGER NOT NULL DEFAULT 0'],
  ['memories', 'legacy_type', 'TEXT']]
const addColumns = db => {
  for (const [table, column, type] of COLUMNS) {
    if (!db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
  }
}

function normalizeMemoryFields(db, previous) {
  const legacyType = previous === undefined || Number(previous) < 11
  const legacyModel = previous === undefined || Number(previous) < 10
  const fields = [
    ...(legacyType ? ['legacy_type = COALESCE(legacy_type, type)'] : []),
    ...(legacyModel ? ["scope = CASE WHEN workspace IS NULL THEN 'account' ELSE 'workspace' END",
      "is_core = CASE WHEN type IN ('user', 'feedback') AND durability = 'permanent' AND workspace IS NULL THEN 1 ELSE 0 END"] : []),
  ]
  if (fields.length) db.exec(`UPDATE memories SET ${fields.join(', ')}`)
}

// The project archive's index (ADR-0004): a store from 0.5.0 or before drops its tables and the
// metadata that marked them on its next start; later starts find nothing to drop. The Markdown
// below memory/projects/ is left as it is. A drop that fails is logged and tried again on the
// next start, without making the store unavailable: the memory items do not depend on it.
const dropProjectArchive = (db, log) => {
  try {
    db.exec('DROP TABLE IF EXISTS project_search; DROP TABLE IF EXISTS project_files')
    db.prepare("DELETE FROM meta WHERE key = 'projects_indexed'").run()
  } catch (error) { log('dropping the project archive tables failed', error) }
}

const stores = new Map()
// The account home of each open connection, for what is kept beside the store (store/domain-files.mjs).
const homes = new WeakMap()
export const homeOf = db => homes.get(db)
// Run with a transaction's connection just before it commits (a hook that throws rolls it back), and
// after it committed or rolled back: store/items.mjs keeps its files in line with the table through them.
export const beforeCommitHooks = new Set(), commitHooks = new Set(), rollbackHooks = new Set()

export function transaction(db, run) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = run()
    for (const hook of beforeCommitHooks) hook(db)
    db.exec('COMMIT')
    for (const hook of commitHooks) hook(db)
    return result
  } catch (error) {
    // Keep the original failure; a rollback, or a hook after it, that also fails must not replace it.
    try { db.exec('ROLLBACK') } catch {}
    for (const hook of rollbackHooks) {
      try { hook(db) } catch (hookError) { console.warn(`[dsh-memory-jzt] after a rollback: ${hookError?.stack ?? hookError}`) }
    }
    throw error
  }
}

/**
 * The reason a failed import shows on the status description and in the 503: the import's own fixed
 * wording, else a fixed text with the error's code, since file system and SQLite messages name account paths.
 */
const failure = error => error?.importReason ? `迁移失败：${error.message}`
  : `迁移失败（${typeof error?.code === 'string' ? error.code : '未知错误'}），详情见 Host 日志。`

/**
 * finishCredentialUpgrade's physical cleanup (VACUUM, WAL checkpoint) runs after the logical
 * transaction has already committed: a credential-free store, with the first-version files already
 * retired. Its failure (another reader still has the WAL open) is not an import failure — nothing
 * rolls back and nothing is left to retry but the checkpoint itself. The wording must not say
 * "迁移失败", which would claim the commit and the file retirement did not happen.
 */
const CLEANUP_PENDING = Symbol('credential-cleanup-pending')
const cleanupPendingError = cause => Object.assign(new Error('记忆已导入，正在清理旧文件，请稍后重试。', { cause }), { [CLEANUP_PENDING]: true })

/** `logger` is the Host's (ctx.logger); the full error goes there, or to the console without one. */
function settle(home, logger) {
  const detail = error => `${error?.stack ?? error}${error?.cause ? `\ncaused by: ${error.cause.stack ?? error.cause}` : ''}`
  const warn = line => { line = `[dsh-memory-jzt] ${line}`; logger?.warn ? logger.warn(line) : console.warn(line) }
  const log = (what, error) => warn(`${what}: ${detail(error)}`)
  let db
  try {
    mkdirSync(join(home, 'memory'), { recursive: true, mode: 0o700 })
    db = new DatabaseSync(join(home, 'memory', 'memory.db'))
    homes.set(db, home)
    db.exec('PRAGMA secure_delete = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000')
    transaction(db, () => {
      db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
      if (!db.prepare("SELECT 1 FROM meta WHERE key='schema_version'").get()) db.exec(SCHEMA)
      // Recovery must find staged files even if the logical upgrade rolls back.
      db.exec("INSERT OR IGNORE INTO meta SELECT 'retirement_key', coalesce((SELECT value FROM meta WHERE key='blocked_hmac_key'),hex(randomblob(32)))")
    })
    const migrateContent = previous => {
      backupOnce(db, home, previous)
      settleContent(db, home, warn)
    }
    const deferred = transaction(db, () => {
      const previous = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value
      if (previous !== undefined) db.exec(SCHEMA)
      // First: the old index's triggers would fail every item write below.
      dropFullTextIndex(db)
      widenExtractionLog(db)
      widenArchiveReasons(db)
      addColumns(db)
      dropProjectArchive(db, log)
      dropVectorStore(db, log)
      const marked = key => db.prepare('SELECT 1 FROM meta WHERE key = ?').get(key)
      try { recoverRetirement(db, home) } catch (error) {
        // Under this write lock the marker can only come from an earlier committed retirement.
        if (marked('credential_files_retired')) throw cleanupPendingError(error)
        throw error
      }
      const guarded = Number(previous) >= 7 && marked('blocked_hmac_key')
      upgradeCredentials(db)
      // Re-checked under the write lock: another process on this home may have just finished.
      const now = new Date().toISOString()
      if (!marked('migrated')) {
        importFirstVersion(db, home)
        db.prepare("INSERT INTO meta (key, value) VALUES ('migrated', ?)").run(now)
      }
      normalizeMemoryFields(db, previous)
      if (!marked('credential_files_retired')) {
        retireFirstVersion(db, home)
        db.prepare("INSERT INTO meta VALUES ('credential_files_retired', ?)").run(now)
      }
      db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
        .run(String(SCHEMA_VERSION))
      if (!guarded && marked('credential_cleanup_pending')) return { existing: previous !== undefined }
      migrateContent(previous)
    })
    try {
      transaction(db, () => recoverRetirement(db, home))
      finishCredentialUpgrade(db)
    } catch (error) { throw cleanupPendingError(error) }
    if (deferred) transaction(db, () => migrateContent(deferred.existing ? SCHEMA_VERSION : undefined))
    transaction(db, () => settleJournal(db, home, warn))
  } catch (error) {
    const committed = error[CLEANUP_PENDING]
    let policies, recoveryPending = false
    try { if (db) transaction(db, () => {
      recoverRetirement(db, home)
      settleJournal(db, home, warn)
    }) } catch (recoveryError) {
      recoveryPending = true
      log('file recovery pending', recoveryError)
    }
    // A committed SQLite store can be waiting on physical cleanup. Its policy is authoritative
    // even while memory reads are unavailable and there is no longer a live v1 policy directory.
    try {
      if (committed || db?.prepare("SELECT 1 FROM meta WHERE key='migrated'").get()) {
        policies = new Map(db.prepare('SELECT * FROM session_policies').all().map(row => [row.key, row]))
      }
    } catch { recoveryPending = true }
    try { db?.close() } catch {}
    if (committed) {
      log('credential cleanup pending', error.cause)
      return { state: 'pending_cleanup', error: error.message, policies, recoveryPending }
    }
    log('migration failed', error)
    return { state: 'failed', error: failure(error), policies, recoveryPending }
  }
  return { state: 'done', db }
}

/** `retry` re-attempts a failed import; a plugin start passes it with the Host's `logger`, readers do not. */
export function openStore(home, { retry = false, logger } = {}) {
  const key = resolve(home)
  let store = stores.get(key)
  if (!store || (retry && !store.db)) { store = settle(key, logger); stores.set(key, store) }
  return store
}

export function closeStore(home) {
  const key = resolve(home)
  stores.get(key)?.db?.close()
  stores.delete(key)
}

/**
 * `run(db)` for a caller outside a running plugin (the carrier, with no Host up). A failed import is
 * re-attempted as a plugin start would; a store this call opened is closed again before it returns,
 * so the caller's process keeps no connection. One the plugin already holds stays open.
 */
export function withStore(home, run) {
  const opened = !stores.get(resolve(home))?.db
  try {
    const store = openStore(home, { retry: true })
    if (!store.db) throw problem(`记忆不可用：${store.error}`, 503)
    return run(store.db)
  } finally { if (opened) closeStore(home) }
}

/** The open database, or a 503 "记忆不可用" while the first-version import has not succeeded. */
export function database(home) {
  const store = openStore(home)
  if (!store.db) throw problem(`记忆不可用：${store.error}`, 503)
  return store.db
}

export function migrationStatus(home) {
  const store = openStore(home)
  return store.db ? { state: 'done' } : { state: store.state ?? 'failed', error: store.error }
}
