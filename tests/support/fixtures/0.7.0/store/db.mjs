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
import { indexMemories, MEMORY_SEARCH_SCHEMA, registerSegmenter } from './memory-index.mjs'
import { VECTOR_SCHEMA } from './vector-schema.mjs'

// 7: memory_vectors and vector_usage (store/vector-schema.mjs), created on the next start.
export const SCHEMA_VERSION = 7

// Memory consolidation (schema 6). archive: one row per item a run took out (its memories row stays,
// status archived): why, the item it went into, the run, and the item as it was. consolidation_runs:
// one row per run, with the four archive counts, the items deleted past retention and the four usage parts of its requests; `watermark`
// is the latest item update the run saw at its start (the new-item threshold counts from it).
// Deleting an item (a forget) deletes its archive rows with the text they keep.
const CONSOLIDATION = `CREATE TABLE IF NOT EXISTS consolidation_runs (id INTEGER PRIMARY KEY AUTOINCREMENT,
  trigger TEXT NOT NULL CHECK (trigger IN ('manual', 'idle', 'threshold', 'schedule')),
  status TEXT NOT NULL CHECK (status IN ('running', 'done', 'paused', 'failed', 'skipped')),
  started_at TEXT NOT NULL, ended_at TEXT, watermark TEXT, checked INTEGER NOT NULL DEFAULT 0,
  exact INTEGER NOT NULL DEFAULT 0, expired INTEGER NOT NULL DEFAULT 0, similarity INTEGER NOT NULL DEFAULT 0, llm INTEGER NOT NULL DEFAULT 0,
  purged INTEGER NOT NULL DEFAULT 0, prompt_tokens_no_cache INTEGER NOT NULL DEFAULT 0, prompt_tokens_cached INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0, reasoning_tokens INTEGER NOT NULL DEFAULT 0, error TEXT);
CREATE TABLE IF NOT EXISTS archive (id INTEGER PRIMARY KEY AUTOINCREMENT, memory_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('exact', 'expired', 'similarity', 'llm')), target_id TEXT, batch_id INTEGER NOT NULL,
  archived_at TEXT NOT NULL, snapshot TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS archive_memory ON archive (memory_id);
CREATE TRIGGER IF NOT EXISTS archive_forget AFTER DELETE ON memories BEGIN DELETE FROM archive WHERE memory_id = old.id; END;`

// status over_limit (schema 5): an extraction not sent because the day's auxiliary usage was over the limit.
const EXTRACTION_LOG = `CREATE TABLE IF NOT EXISTS extraction_log (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, at TEXT NOT NULL,
  from_seq INTEGER NOT NULL, to_seq INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('done', 'failed', 'skipped', 'over_limit')),
  attempt INTEGER NOT NULL, provider TEXT, model TEXT, input_bytes INTEGER, operations INTEGER, error TEXT, usage_id INTEGER);
CREATE INDEX IF NOT EXISTS extraction_log_session ON extraction_log (session_id, id);`

// category, source_label, updated_day and edited_by_user only serve the first-version
// whole-document interface (removed with ticket 10); legacy_label is its project tag.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK (id = 1), enabled INTEGER NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('auto', 'explicit')), revision INTEGER NOT NULL, updated_at TEXT);
CREATE TABLE IF NOT EXISTS blocked (position INTEGER PRIMARY KEY, text TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY, content TEXT NOT NULL,
  type TEXT NOT NULL CHECK (type IN ('user', 'feedback', 'project', 'reference')),
  durability TEXT NOT NULL CHECK (durability IN ('permanent', 'temporary')), expires_at TEXT, workspace TEXT,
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
CREATE TABLE IF NOT EXISTS aux_usage (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, day TEXT NOT NULL, kind TEXT NOT NULL,
  session_id TEXT, prompt_tokens_no_cache INTEGER NOT NULL, prompt_tokens_cached INTEGER NOT NULL,
  completion_tokens INTEGER NOT NULL, reasoning_tokens INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS aux_usage_day ON aux_usage (day);
CREATE TABLE IF NOT EXISTS local_config (key TEXT PRIMARY KEY, value TEXT NOT NULL);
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
const COLUMNS = [['memories', 'pending_of', 'TEXT'], ['session_policies', 'time_zone', 'TEXT'],
  ['extraction_cursors', 'postponed_day', 'TEXT'], ['extraction_cursors', 'postponed_route', 'TEXT'], ['memories', 'consolidated_at', 'TEXT'],
  ['consolidation_runs', 'purged', 'INTEGER NOT NULL DEFAULT 0']]
const addColumns = db => {
  for (const [table, column, type] of COLUMNS) {
    if (!db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = ?`).get(column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
  }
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

export function transaction(db, run) {
  db.exec('BEGIN IMMEDIATE')
  try { const result = run(); db.exec('COMMIT'); return result } catch (error) {
    // Keep the original failure; a rollback that also fails must not replace it.
    try { db.exec('ROLLBACK') } catch {}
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
  const log = (what, error) => { const line = `[dsh-memory-jzt] ${what}: ${detail(error)}`; logger?.warn ? logger.warn(line) : console.warn(line) }
  let db
  try {
    mkdirSync(join(home, 'memory'), { recursive: true, mode: 0o700 })
    db = new DatabaseSync(join(home, 'memory', 'memory.db'))
    db.exec('PRAGMA secure_delete = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000')
    registerSegmenter(db)
    db.exec(SCHEMA + MEMORY_SEARCH_SCHEMA + VECTOR_SCHEMA)
    transaction(db, () => {
      // Recovery must find staged files even if the logical upgrade rolls back.
      db.exec("INSERT OR IGNORE INTO meta SELECT 'retirement_key', coalesce((SELECT value FROM meta WHERE key='blocked_hmac_key'),hex(randomblob(32)))")
    })
    transaction(db, () => {
      widenExtractionLog(db)
      addColumns(db)
      dropProjectArchive(db, log)
      const marked = key => db.prepare('SELECT 1 FROM meta WHERE key = ?').get(key)
      try { recoverRetirement(db, home) } catch (error) {
        // Under this write lock the marker can only come from an earlier committed retirement.
        if (marked('credential_files_retired')) throw cleanupPendingError(error)
        throw error
      }
      upgradeCredentials(db)
      // Re-checked under the write lock: another process on this home may have just finished.
      const now = new Date().toISOString()
      if (!marked('migrated')) {
        importFirstVersion(db, home)
        db.prepare("INSERT INTO meta (key, value) VALUES ('migrated', ?)").run(now)
      }
      if (!marked('credential_files_retired')) {
        retireFirstVersion(db, home)
        db.prepare("INSERT INTO meta VALUES ('credential_files_retired', ?)").run(now)
      }
      // Items written before the memory index existed (schema 2) are indexed once.
      if (!marked('memories_indexed')) {
        indexMemories(db)
        db.prepare("INSERT INTO meta (key, value) VALUES ('memories_indexed', ?)").run(now)
      }
      db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value")
        .run(String(SCHEMA_VERSION))
    })
    try {
      transaction(db, () => recoverRetirement(db, home))
      finishCredentialUpgrade(db)
    } catch (error) { throw cleanupPendingError(error) }
  } catch (error) {
    const committed = error[CLEANUP_PENDING]
    let policies, recoveryPending = false
    try { if (db) transaction(db, () => recoverRetirement(db, home)) } catch (recoveryError) {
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
