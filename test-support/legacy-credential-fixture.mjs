export async function legacyWriter(home, version = '0.6.0') {
  if (!['0.6.0', '0.7.0'].includes(version)) throw new Error(`Unknown fixture: ${version}`)
  const old = await import(`./fixtures/${version}/store/memory.mjs`)
  const conn = await import(`./fixtures/${version}/store/db.mjs`)
  return { old, db: conn.database(home), close: () => conn.closeStore(home) }
}
