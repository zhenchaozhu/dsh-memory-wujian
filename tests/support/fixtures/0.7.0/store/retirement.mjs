// All callers hold the account SQLite write lock. Prepare every replacement before moving any
// original. A SQLite commit token decides whether interrupted renames roll back or stand.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, readdirSync, rmdirSync, lstatSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createHmac, randomUUID } from 'node:crypto'

function stagingPath(db) {
  const row = db.prepare("SELECT value FROM meta WHERE key='retirement_key'").get()
  return row && 'memory/.credential-retirement-' + createHmac('sha256', row.value).update('file recovery').digest('hex')
}
const allowed = /^(?:product\/memory(?:\.v1-backup(?:\.\d+)?)?\.json|memory\/(?:entries(?:\.v1-backup(?:\.\d+)?)?\.json|AGENTS\.md|session-policies(?:\.v1-backup(?:\.\d+)?)?(?:\/[0-9a-f]{64}\.json)?|\.credential-retirement-[0-9a-f]{64}\/\d+\.(?:old|new)))$/

// Manifest paths are portable, including manifests left by earlier Windows writers.
function manifestPath(path) {
  const relative = path.replaceAll('\\', '/')
  if (!allowed.test(relative)) throw new Error('旧记忆恢复记录无效')
  return relative
}

export function recoverRetirement(db, home) {
  const stage = stagingPath(db)
  if (!stage) return
  const dir = join(home, stage), manifest = join(dir, 'moves.json')
  if (!existsSync(dir)) return
  if (!lstatSync(dir).isDirectory()) throw new Error('旧记忆恢复目录无效')
  const names = readdirSync(dir)
  if (names.some(name => !/^(?:moves\.json|prepared|\d+\.(?:old|new))$/.test(name) || !lstatSync(join(dir, name)).isFile())) throw new Error('旧记忆恢复文件无效')
  if (existsSync(manifest)) {
    const { token, moves } = JSON.parse(readFileSync(manifest, 'utf8'))
    if (!db.prepare("SELECT 1 FROM meta WHERE key='retirement' AND value=?").get(token)) {
      for (const [from, to] of moves.map(pair => pair.map(manifestPath)).reverse()) {
        if (!existsSync(join(home, from)) && existsSync(join(home, to))) renameSync(join(home, to), join(home, from))
      }
    }
    rmSync(manifest)
  }
  for (const name of readdirSync(dir)) rmSync(join(dir, name))
  rmdirSync(dir)
}

export function publishRetirement(db, home, replacements, renames, agents) {
  if (!replacements.length && !renames.length && !agents) return
  const stage = stagingPath(db), dir = join(home, stage), moves = [], token = randomUUID()
  mkdirSync(dir, { mode: 0o700 })
  for (const [file, text] of replacements) {
    const stem = `${stage}/${moves.length}`
    writeFileSync(join(home, stem + '.new'), text, { mode: 0o600, flag: 'wx' })
    moves.push([manifestPath(file), stem + '.old'], [stem + '.new', manifestPath(file)])
  }
  moves.push(...renames.map(pair => pair.map(manifestPath)))
  if (agents) moves.push(['memory/AGENTS.md', `${stage}/${moves.length}.old`])
  writeFileSync(join(dir, 'prepared'), JSON.stringify({ token, moves }), { mode: 0o600 })
  renameSync(join(dir, 'prepared'), join(dir, 'moves.json'))
  for (const [from, to] of moves) renameSync(join(home, from), join(home, to))
  db.prepare("INSERT OR REPLACE INTO meta VALUES ('retirement',?)").run(token)
}
