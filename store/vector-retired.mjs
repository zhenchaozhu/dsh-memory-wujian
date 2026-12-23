// ADR-0005: vector retrieval is gone. A store from 0.7.0 drops what it kept for it on open (the
// vectors, their usage and the switch, endpoint and model settings), and the endpoint key it kept in
// the Host's credential store (DSH `credentials` service) is removed at start. Neither blocks the
// plugin: a drop or delete that fails is logged and tried again on the next start.

/** The credential record vector retrieval used, `<plugin scope>/<id>`. */
const VECTOR_KEY = 'dsh-memory-jzt/vector-endpoint'

/** On open, inside the upgrade's transaction; later opens find nothing left to drop. */
export function dropVectorStore(db, log) {
  try {
    db.exec(`DROP TRIGGER IF EXISTS memory_vectors_content; DROP TRIGGER IF EXISTS memory_vectors_forget;
      DROP INDEX IF EXISTS vector_usage_day; DROP TABLE IF EXISTS memory_vectors; DROP TABLE IF EXISTS vector_usage`)
    db.prepare("DELETE FROM local_config WHERE key IN ('vector_enabled', 'vector_base_url', 'vector_model')").run()
  } catch (error) { log('dropping the vector tables failed', error) }
}

/**
 * Remove the endpoint key from the Host's credential store, if there is a store and a record.
 * Never throws. Only the record's id is passed to the store, never its value, so the full error is logged.
 * @returns {Promise<void>}
 */
export async function retireVectorKey(ctx) {
  try {
    const credentials = ctx.get?.('credentials')
    if (!credentials || (await credentials.describeRecord(VECTOR_KEY))?.configured !== true) return
    await credentials.deleteRecord(VECTOR_KEY)
  } catch (error) {
    ctx.logger?.warn?.(`[dsh-memory-jzt] the retired vector endpoint key could not be removed from the credential store: ${error?.stack ?? error}`)
  }
}
