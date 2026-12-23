// Writes the plugin has not confirmed yet. The client asks before creating a session and
// waits, so a just-disabled item can't reach the first request (QA-REG-01).
export function createWrites() {
  const open = new Set()
  return {
    /** Track one write; the returned promise is the write itself. */
    track(promise) {
      const tracked = Promise.resolve(promise)
      const settled = tracked.then(() => {}, () => {}).finally(() => open.delete(settled))
      open.add(settled)
      return tracked
    },
    pending: () => open.size > 0,
    /** Resolves once every write tracked so far, and any started meanwhile, has settled. */
    async settled() { while (open.size) await Promise.all([...open]) },
  }
}
