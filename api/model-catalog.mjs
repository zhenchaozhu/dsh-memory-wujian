// The models the settings page offers for the auxiliary requests (GET /product/memory/settings?models=1),
// projected from the injected DSH llm service the way DSH's own model catalog does it
// (dsh-api-session-controller buildModelCatalog): the registered provider routes from
// `listProviders()`, each one's `listModels(id)`, and only groups that answered with at least one
// model. A dormant provider (declared in `listConfigurableProviders()` but with no adapter, e.g. not
// configured or not signed in) is not in `listProviders()` and cannot take a request, so it is not
// offered. Only names and ids leave the plugin: no endpoint, no credential.

export const MODEL_LIST_TIMEOUT_MS = 3000

function within(promise, ms) {
  let timer
  const late = new Promise((_, fail) => { timer = setTimeout(() => fail(new Error(`no answer within ${ms} ms`)), ms) })
  return Promise.race([promise, late]).finally(() => clearTimeout(timer))
}
const text = value => typeof value === 'string' && value.length > 0

/**
 * @param {{ listProviders?: Function, listModels?: Function } | undefined} llm the DSH llm service (`ctx.llm`)
 * @param {{ timeoutMs?: number, logger?: { warn: Function } }} options how long one provider's listModels may take
 * @returns {Promise<{ provider: string, name: string, models: { id: string, name: string }[] }[]>} in the
 *   registry's order; a provider that throws, times out or lists nothing is left out
 */
export async function modelCatalog(llm, { timeoutMs = MODEL_LIST_TIMEOUT_MS, logger } = {}) {
  if (typeof llm?.listProviders !== 'function' || typeof llm.listModels !== 'function') return []
  let providers
  try { providers = llm.listProviders() } catch (error) {
    logger?.warn(`memory settings: cannot list providers: ${error?.message ?? error}`)
    return []
  }
  const groups = await Promise.all((Array.isArray(providers) ? providers : []).filter(provider => text(provider?.id)).map(async provider => {
    try {
      const models = await within(Promise.resolve().then(() => llm.listModels(provider.id)), timeoutMs)
      const offered = (Array.isArray(models) ? models : []).filter(model => text(model?.id)).map(model => ({ id: model.id, name: text(model.name) ? model.name : model.id }))
      return { provider: provider.id, name: text(provider.name) ? provider.name : provider.id, models: offered }
    } catch (error) {
      logger?.warn(`memory settings: models of provider ${provider.id} skipped: ${error?.message ?? error}`)
      return null
    }
  }))
  return groups.filter(group => group && group.models.length > 0)
}
