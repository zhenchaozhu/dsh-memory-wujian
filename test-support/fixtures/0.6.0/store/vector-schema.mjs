// Schema 7: memory vectors and vector usage (read and written by store/vectors.mjs). Apart from
// that module so store/db.mjs can create the tables without importing it.
// memory_vectors: one vector per item, the model that made it, its dimension and the
// Float32Array's bytes; changing an item's content (or its id, or deleting it) drops the vector.
// vector_usage: one row per answered embeddings request, apart from aux_usage and the daily limit.
export const VECTOR_SCHEMA = `
CREATE TABLE IF NOT EXISTS memory_vectors (memory_id TEXT PRIMARY KEY, model TEXT NOT NULL, dim INTEGER NOT NULL,
  vector BLOB NOT NULL, updated_at TEXT NOT NULL);
CREATE TRIGGER IF NOT EXISTS memory_vectors_content AFTER UPDATE OF id, content ON memories
  WHEN old.content IS NOT new.content OR old.id IS NOT new.id BEGIN DELETE FROM memory_vectors WHERE memory_id = old.id; END;
CREATE TRIGGER IF NOT EXISTS memory_vectors_forget AFTER DELETE ON memories BEGIN DELETE FROM memory_vectors WHERE memory_id = old.id; END;
CREATE TABLE IF NOT EXISTS vector_usage (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL, day TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('backfill', 'query')), model TEXT NOT NULL, inputs INTEGER NOT NULL,
  prompt_tokens INTEGER NOT NULL, total_tokens INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS vector_usage_day ON vector_usage (day);
`
