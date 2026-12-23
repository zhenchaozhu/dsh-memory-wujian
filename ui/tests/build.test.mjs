// The page ships as one ES module with its own Vue runtime plus one style sheet.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'vite'

test('构建产出单个 ESM 文件（自带 Vue 运行时）和一份样式，类名都带 jzt-mem- 前缀', async t => {
  const outDir = mkdtempSync(join(tmpdir(), 'memory-ui-build-'))
  t.after(() => rmSync(outDir, { recursive: true, force: true }))
  await build({ configFile: new URL('../vite.config.mjs', import.meta.url).pathname, logLevel: 'silent', build: { outDir, emptyOutDir: true } })
  assert.deepEqual(readdirSync(outDir).sort(), ['memory-settings.css', 'memory-settings.js'])
  const script = readFileSync(join(outDir, 'memory-settings.js'), 'utf8')
  assert.doesNotMatch(script, /^\s*import\s/m, '不能依赖外部模块')
  assert.match(script, /customElements\.define/)
  assert.match(script, /jzt-memory-settings/)
  const style = readFileSync(join(outDir, 'memory-settings.css'), 'utf8')
  const classes = [...style.matchAll(/\.([a-zA-Z][\w-]*)/g)].map(match => match[1])
  assert.ok(classes.length)
  assert.deepEqual(classes.filter(name => !name.startsWith('jzt-mem-')), [])
  // ADR-0002: colours come only from the agreed CSS variables; a literal may appear only as a var() fallback.
  let outside = style, previous
  do { previous = outside; outside = outside.replace(/var\((?:[^()]|\([^()]*\))*\)/g, '') } while (outside !== previous)
  assert.deepEqual(outside.match(/#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\(/g) ?? [], [], '样式里只用约定的 CSS 变量，字面颜色只能作 var() 的回退值')
  const AGREED = ['--accent', '--accent-hover', '--text', '--muted', '--text-disabled', '--line', '--page', '--surface', '--soft',
    '--danger', '--danger-soft', '--warning-text', '--warning-soft', '--jzt-mem-overlay']
  assert.deepEqual([...new Set([...style.matchAll(/var\(\s*(--[\w-]+)/g)].map(match => match[1]))].filter(name => !AGREED.includes(name)), [], '只用约定的 CSS 变量')
  // Every card's title: 14px, medium weight.
  const title = style.match(/\.jzt-mem-card-title\{([^}]*)\}/)?.[1] ?? ''
  assert.match(title, /font-size:\s*14px/)
  assert.match(title, /font-weight:\s*500/)
})
