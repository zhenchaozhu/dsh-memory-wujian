// The settings page's script and style, built into ui/dist by `npm run build` and shipped
// in the package. The client loads them through the carrier's same-origin proxy.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const DIST = fileURLToPath(new URL('../ui/dist/', import.meta.url))
const FILES = {
  'element.js': ['memory-settings.js', 'text/javascript; charset=utf-8'],
  'element.css': ['memory-settings.css', 'text/css; charset=utf-8'],
}

/** @returns {{ status: 200, type: string, body: Buffer } | { status: number, error: string }} */
export function uiAsset(name, dir = DIST) {
  const file = FILES[name]
  if (!file) return { status: 404, error: '接口不存在。' }
  try { return { status: 200, type: file[1], body: readFileSync(join(dir, file[0])) } } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return { status: 503, error: `记忆设置页资源缺失：ui/dist/${file[0]}，请先运行 npm run build。` }
  }
}
