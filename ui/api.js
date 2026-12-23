// The settings page's calls to the plugin's internal API, through the client's same-origin
// proxy. Every write names one item and the version it was read at; a stale one answers 409.
const fail = async response => {
  let body = {}
  try { body = await response.json() } catch {}
  return Object.assign(new Error(body.error || `HTTP ${response.status}`), { status: response.status },
    Number.isInteger(body.version) ? { version: body.version } : {})
}

/**
 * `signal` cancels reads when the element is removed. A write is not cancelled: once sent
 * the plugin may already have applied it, and the client still waits for its answer.
 */
export function createApi({ base = '', signal } = {}) {
  async function request(url, method = 'GET', body) {
    const response = await fetch(base + url, { method, signal: method === 'GET' ? signal : undefined, cache: 'no-store',
      headers: body === undefined ? { accept: 'application/json' } : { accept: 'application/json', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body) })
    if (!response.ok) throw await fail(response)
    return response.json()
  }
  const call = (path, method, body) => request('/product/memory' + path, method, body)
  const item = id => '/items/' + encodeURIComponent(id)
  return {
    /** `{ models: true }` also lists the models the auxiliary requests can use: `models: [{ provider, name, models: [{ id, name }] }]`. */
    settings: ({ models = false } = {}) => call(models ? '/settings?models=1' : '/settings'),
    saveSettings: change => call('/settings', 'PUT', change),
    list: (query = {}) => call('/items?' + new URLSearchParams(Object.entries(query).filter(([, value]) => value))),
    create: async input => (await call('/items', 'POST', input)).item,
    update: async (id, version, change) => (await call(item(id), 'PATCH', { ...change, version })).item,
    forget: async (id, version) => { await call(`${item(id)}?version=${version}`, 'DELETE') },
    preview: (workspace = '') => call('/preview' + (workspace ? '?' + new URLSearchParams({ workspace }) : '')),
    importFile: file => call('/import', 'POST', file),
    exportFile: () => call('/export'),
    // 待确认: `version` is the original's, as the page showed it; 409 when it changed.
    pending: async () => (await call('/pending')).items,
    resolvePending: async (id, choice, version) => (await call(`/pending/${encodeURIComponent(id)}/resolve`, 'POST', { choice, version })).item,
    archived: async () => (await call('/archived')).items,
    restore: async id => (await call(`/archived/${encodeURIComponent(id)}/restore`, 'POST')).item,
    runs: async () => (await call('/consolidation/runs')).runs,
    /** Start a run by hand: `{ id }`; 409 while one runs. */
    consolidate: () => call('/consolidation', 'POST', {}),
    /** The next run's steps without the model, worked out without writing: `{ checked, items, counts, modelSteps }`; 409 while a run is going. */
    previewConsolidation: () => call('/consolidation/preview'),
    /** The plugin status description; `consolidation: { canUseModel, reason? }` (null while the store is unavailable). */
    status: () => request('/product/memory-plugin/status'),
  }
}
