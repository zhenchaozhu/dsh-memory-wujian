// Plugin effects the way the Host runs them: each effect starts when it is registered, and a stop
// runs every disposer, the last registered first. A disposer that throws does not keep the earlier
// ones from running; the first failure is rethrown once all have run.

/** `effect` goes on the plugin context; `started()` waits for every effect; `stop()` runs once. */
export function hostEffects() {
  const effects = []
  let stopping
  const started = () => Promise.all(effects)
  async function disposeAll() {
    const disposers = await started()
    const failures = []
    for (const dispose of disposers.reverse()) {
      try { await dispose?.() } catch (error) { failures.push(error) }
    }
    if (failures.length) throw failures[0]
  }
  return {
    effect: fn => { effects.push(fn()) },
    started,
    stop: () => (stopping ??= disposeAll()),
  }
}
