import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../../index.mjs'
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { closeStore } from '../../store/db.mjs'

test('Desktop uses a profile-specific store when no account home is supplied', t => {
  const profile = mkdtempSync(join(tmpdir(), 'memory-profile-'))
  const previous = process.env.DSH_PROFILE_DIR
  const home = join(profile, 'dsh-memory-wujian')
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = previous
    closeStore(home)
    rmSync(profile, { recursive: true, force: true })
  })
  process.env.DSH_PROFILE_DIR = profile
  apply({ on() {}, effect() {}, tools: { register() {} }, systemPrompt: {
    section() {}, getSectionOrder: () => 1,
  } }, {})
  assert.ok(existsSync(join(home, 'memory', 'memory.db')))
})

test('DeepSeek Harness 的 profileContext 目录优先于 DSH_PROFILE_DIR 环境变量', t => {
  const contextDir = mkdtempSync(join(tmpdir(), 'memory-profile-context-'))
  const envDir = mkdtempSync(join(tmpdir(), 'memory-profile-env-'))
  const previous = process.env.DSH_PROFILE_DIR
  const home = join(contextDir, 'dsh-memory-wujian')
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_PROFILE_DIR
    else process.env.DSH_PROFILE_DIR = previous
    closeStore(home)
    rmSync(contextDir, { recursive: true, force: true })
    rmSync(envDir, { recursive: true, force: true })
  })
  process.env.DSH_PROFILE_DIR = envDir
  apply({
    get: name => name === 'profileContext' ? { dir: contextDir } : undefined,
    on() {}, effect() {}, tools: { register() {} },
    systemPrompt: { section() {}, getSectionOrder: () => 1 },
  }, {})
  assert.ok(existsSync(join(home, 'memory', 'memory.db')))
  assert.equal(existsSync(join(envDir, 'dsh-memory-wujian')), false)
})

// Workspace items reach the model through the working set (relevance.test.mjs), never this section.
test('system prompt section carries account-wide preferences only, in every workspace', t => {
  const home = mkdtempSync(join(tmpdir(), 'memory-plugin-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  mkdirSync(join(home, 'memory'))
  writeFileSync(join(home, 'memory/entries.json'), JSON.stringify({ memory: { enabled: true, items: [
    { text: '旧标签偏好', project: 'legacy' }, { text: '当前项目偏好', workspace: '/project/a' },
  ] } }))
  let render
  apply({ on() {}, effect() {}, tools: { register() {} }, systemPrompt: {
    section: spec => { render = spec.text }, getSectionOrder: () => 1,
    context() {}, getContextOrder: () => 1,
  } }, { home })
  const prompt = cwd => render({ agent: { session: { id: 's', header: { cwd } } } })
  assert.doesNotMatch(prompt('/project/a'), /当前项目偏好/)
  assert.doesNotMatch(prompt('/project/b'), /当前项目偏好/)
  assert.match(prompt('/project/a'), /旧标签偏好/)
  assert.match(prompt('/project/b'), /旧标签偏好/)
  // After migration the first-version file is a backup; editing it changes nothing.
  writeFileSync(join(home, 'memory/entries.json'), JSON.stringify({ memory: { items: [{ text: '迁移后手改的文件' }] } }))
  assert.doesNotMatch(prompt('/project/a'), /迁移后手改的文件/)
  assert.match(prompt('/project/a'), /旧标签偏好/)
})
