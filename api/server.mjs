// Loopback internal HTTP for the product carrier. The carrier picks the account home
// and reads the endpoint file; pages never see the secret or choose the home.
import { createServer } from 'node:http'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { readPolicy, storedPolicy, validTimeZone, writePolicy } from '../store/policy.mjs'
import { migrationStatus } from '../store/db.mjs'
import { readAuxConfig, writeWorkbenchZone } from '../store/config.mjs'
import { getTodayUsage } from '../store/usage.mjs'
import { memoryRequest } from './memory-routes.mjs'
import { uiAsset } from './ui-assets.mjs'
import { modelAccess } from '../consolidation/model-access.mjs'

export const UI_API_VERSION = 1
export const endpointFile = home => join(home, 'memory', 'plugin-endpoint.json')
const problem = (message, status = 400) => Object.assign(new Error(message), { status })
const optionalText = path => { try { return readFileSync(path, 'utf8') } catch { return undefined } }
const sendJson = (response, status, data) => {
  response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  response.end(JSON.stringify(data))
}

async function body(request, limit = 131072) {
  const chunks = []; let bytes = 0
  for await (const chunk of request) {
    bytes += chunk.length
    if (bytes <= limit) chunks.push(chunk)
  }
  if (bytes > limit) throw problem('请求体过大。', 413)
  if (!bytes) return {}
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw problem('请求体不是合法 JSON。') }
}

// Re-enabling starts memory at the session's next event so earlier private turns stay out.
async function nextSessionSeq(ctx, id, snapshot) {
  const known = ctx.sessions.get(id)?.seq ?? snapshot.eventCount
  if (Number.isSafeInteger(known)) return known
  const handle = await ctx.sessionPersistence.open(id, 'read')
  try {
    const { events } = await handle.read()
    return ctx.sessions.get(id)?.seq ?? events.length
  } finally { await handle.close() }
}

async function sessionPolicy(ctx, home, id, request) {
  const session = /^[\w-][\w.-]*$/.test(id) && await ctx.sessionPersistence.stat(id)
  if (!session) throw problem('会话不存在。', 404)
  const workspace = session.header.cwd
  if (request.method === 'GET') {
    // A first read records the default, so a workspace-less session can still pass the write gate.
    // While the first-version import keeps failing its files are only read, never written.
    const stored = storedPolicy(home, id), enabled = stored?.enabled ?? true
    if ((!stored || stored.workspace !== workspace) && migrationStatus(home).state === 'done') writePolicy(home, id, enabled, workspace)
    return { enabled }
  }
  if (request.method !== 'PUT') throw problem('仅支持 GET 与 PUT。', 405)
  const input = await body(request)
  if (typeof input?.enabled !== 'boolean') throw problem('enabled 必须为布尔值。')
  // Take the cursor after the body arrives so turns appended meanwhile stay excluded.
  let start
  if (input.enabled && !readPolicy(home, id).enabled) {
    const current = await ctx.sessionPersistence.stat(id)
    if (!current) throw problem('会话不存在。', 404)
    start = await nextSessionSeq(ctx, id, current)
  }
  // The workbench's time zone (optional): send times in automatic extraction are written in it, and
  // the latest one reported is the account's for its daily limit and usage days (Q-22).
  // A name the runtime does not know is ignored rather than failing the switch.
  const timeZone = validTimeZone(input.timeZone) ? input.timeZone : undefined
  const result = writePolicy(home, id, input.enabled, workspace, start, timeZone)
  if (timeZone) writeWorkbenchZone(home, timeZone)
  return result
}

/**
 * The plugin's HTTP surface: status, the settings page's memory API, and the per-session policy.
 * Used by the loopback carrier (behind its secret) and the DeepSeek Harness Web routes (behind
 * WebServer authentication plus the owner check in mountMemoryWeb).
 *
 * @param {{ now?: () => Date, idleMs?: number, consolidation?: object, consolidationWindow?: object, consolidationTime?: string,
 * }} options
 *   passed on to memoryRequest (api/memory-routes.mjs): the plugin's clock (auxiliary/clock.mjs), configured idle time,
 *   consolidation window and daily time, and the running consolidation
 */
export function memoryRequestHandler(ctx, home, options) {
  return async (request, response) => {
    try {
      const url = new URL(request.url, 'http://127.0.0.1'), parts = url.pathname.split('/').filter(Boolean)
      if (parts.length === 3 && parts[0] === 'product' && parts[1] === 'memory-plugin' && parts[2] === 'status') {
        if (request.method !== 'GET') throw problem('仅支持 GET。', 405)
        // Today's auxiliary usage against the daily limit, and whether consolidation can ask the model
        // (canUseModel, with the reason when it cannot); both null while the store is unavailable.
        const migration = migrationStatus(home), clock = () => options.now?.() ?? new Date(), now = clock()
        if (migration.state !== 'done') return sendJson(response, 200, { uiApiVersion: UI_API_VERSION, loaded: true, migration, usage: null, consolidation: null })
        const usage = { today: getTodayUsage(home, now), dailyLimit: readAuxConfig(home).dailyLimit }
        const { canUseModel, reason } = modelAccess(home, { llm: ctx.llm, now: clock })
        return sendJson(response, 200, { uiApiVersion: UI_API_VERSION, loaded: true, migration, usage, consolidation: { canUseModel, ...(reason ? { reason } : {}) } })
      }
      if (parts.length === 4 && parts[0] === 'product' && parts[1] === 'memory' && parts[2] === 'ui') {
        if (request.method !== 'GET') throw problem('仅支持 GET。', 405)
        const asset = uiAsset(parts[3])
        if (asset.status !== 200) return sendJson(response, asset.status, { error: asset.error })
        response.writeHead(200, { 'content-type': asset.type, 'cache-control': 'no-store' })
        return response.end(asset.body)
      }
      if (parts[0] === 'product' && parts[1] === 'memory') {
        const { status = 200, data } = await memoryRequest(home, parts.slice(2), request, url, body, { ...options, llm: ctx.llm, logger: ctx.logger })
        return sendJson(response, status, data)
      }
      if (parts.length === 4 && parts[0] === 'product' && parts[1] === 'sessions' && parts[3] === 'memory-policy') {
        return sendJson(response, 200, await sessionPolicy(ctx, home, parts[2], request))
      }
      throw problem('接口不存在。', 404)
    } catch (error) {
      const status = error.status ?? 500
      if (status >= 500) ctx.logger?.warn(`memory request failed: ${error.stack ?? error}`)
      // Only deliberate problems carry their own wording; an unexpected error may name account paths.
      const message = error.status ? error.message : '记忆插件内部错误，详情见 Host 日志。'
      // A conflict carries the item's current version for the retry.
      sendJson(response, status, { error: message, ...(Number.isInteger(error.version) ? { version: error.version } : {}) })
    }
  }
}

/**
 * Mount the memory API on the official DeepSeek Harness Web server when that service is composed.
 * WebServer admission requires an authenticated Peer; the routes additionally accept only the owner,
 * so another peer such as a shared viewer cannot read or change the owner's memories.
 */
export function mountMemoryWeb(ctx, home, options) {
  ctx.inject(['webServer'], scope => {
    const handle = memoryRequestHandler(ctx, home, options)
    const handler = (request, response, peer) => {
      if (peer?.principal?.kind !== 'owner') {
        sendJson(response, 403, { error: '仅账号所有者可以访问长期记忆。' })
        return
      }
      return handle(request, response)
    }
    scope.effect(() => {
      const disposers = [
        scope.webServer.register({ kind: 'exact', path: '/product/memory-plugin/status', auth: 'required', handler }),
        scope.webServer.register({ kind: 'prefix', path: '/product/memory', auth: 'required', handler }),
      ]
      return () => { for (const dispose of disposers) dispose() }
    }, 'dsh-memory-wujian: web routes')
  })
}

export async function serve(ctx, home, options) {
  const secret = randomBytes(32).toString('hex')
  const handle = memoryRequestHandler(ctx, home, options)
  const server = createServer(async (request, response) => {
    const supplied = Buffer.from(String(request.headers['x-memory-plugin-secret'] ?? ''))
    if (supplied.length !== secret.length || !timingSafeEqual(supplied, Buffer.from(secret))) return sendJson(response, 401, { error: '未授权' })
    return handle(request, response)
  })
  await new Promise((done, fail) => { server.once('error', fail); server.listen(0, '127.0.0.1', done) })
  const close = () => new Promise(done => { server.close(done); server.closeAllConnections() })
  const path = endpointFile(home), temp = path + '.' + randomUUID(), record = JSON.stringify({ port: server.address().port, secret })
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    writeFileSync(temp, record, { flag: 'wx', mode: 0o600 })
    renameSync(temp, path)
  } catch (error) { await close(); throw error } finally { rmSync(temp, { force: true }) }
  return async () => {
    // A newer instance may already own the file; only withdraw our own address.
    try { if (optionalText(path) === record) rmSync(path, { force: true }) } finally { await close() }
  }
}
