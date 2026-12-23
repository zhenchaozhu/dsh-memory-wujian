// The archive table (schema 6): one row per item a run took out (its memories row stays, status
// archived): why, the item it went into, the run, and the item as it was. Deleting an item (a forget)
// deletes its archive rows with the text they keep.
// unused / overflow (ADR-0008): archived as not read for 30 days, or past the 256-item cap.
const TABLE = name => `CREATE TABLE IF NOT EXISTS ${name} (id INTEGER PRIMARY KEY AUTOINCREMENT, memory_id TEXT NOT NULL,
  reason TEXT NOT NULL CHECK (reason IN ('exact', 'expired', 'similarity', 'llm', 'unused', 'overflow')), target_id TEXT, batch_id INTEGER NOT NULL,
  archived_at TEXT NOT NULL, snapshot TEXT NOT NULL);`
const AROUND = `CREATE INDEX IF NOT EXISTS archive_memory ON archive (memory_id);
CREATE TRIGGER IF NOT EXISTS archive_forget AFTER DELETE ON memories BEGIN DELETE FROM archive WHERE memory_id = old.id; END;`

export const ARCHIVE = `${TABLE('archive')}\n${AROUND}`

// The reason CHECK is fixed at creation: a table from before ADR-0008 is rebuilt once with the two
// new reasons, its rows, ids and id counter kept; the trigger on memories that names it is dropped and made again.
export function widenArchiveReasons(db) {
  const sql = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'archive'").get()?.sql ?? ''
  if (sql.includes("'overflow'")) return
  const seq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'archive'").get()?.seq
  db.exec(`DROP TRIGGER IF EXISTS archive_forget; ${TABLE('archive_v8')} INSERT INTO archive_v8 SELECT * FROM archive; DROP TABLE archive;
    ALTER TABLE archive_v8 RENAME TO archive; ${AROUND}`)
  if (seq != null) db.prepare("UPDATE sqlite_sequence SET seq = max(seq, ?) WHERE name = 'archive'").run(seq)
}
