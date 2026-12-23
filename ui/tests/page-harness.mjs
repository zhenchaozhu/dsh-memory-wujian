// Renders the settings page components in Node for the page tests, after agent-client's
// personalization render test: Vite compiles the single-file components, a minimal custom
// renderer keeps the node tree with its props and listeners, and the tests press buttons.
import { after, before } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'vite'
import vue from '@vitejs/plugin-vue'
import * as Vue from 'vue'

let server
const loaded = {}
// ssrLoadModule runs the module in Node; the wrapper keeps the client render functions.
function clientVue() {
  const plugin = vue()
  const client = options => ({ ...options, ssr: false })
  return { ...plugin, name: 'vue-client-in-node',
    load(id, options) { return plugin.load?.call(this, id, client(options)) },
    transform(code, id, options) { return plugin.transform?.call(this, code, id, client(options)) } }
}
before(async () => {
  server = await createServer({
    root: new URL('..', import.meta.url).pathname, configFile: false, plugins: [clientVue()], optimizeDeps: { noDiscovery: true, include: [] },
    server: { middlewareMode: true, hmr: false, ws: false, watch: { ignored: ['**/*'] } }, appType: 'custom', logLevel: 'error',
  })
  loaded.MemorySettings = (await server.ssrLoadModule('/MemorySettings.vue')).default
})
after(async () => { await server?.close() })

export const textOf = node => node.tag === '#comment' ? '' : node.text + node.children.map(textOf).join('')
export const findAll = (root, predicate) => [root, ...root.children.flatMap(child => findAll(child, () => true))].filter(predicate)
export const byLabel = (root, label) => findAll(root, node => node.props['aria-label'] === label)[0]
export const byClass = (root, name) => findAll(root, node => String(node.props.class ?? '').split(/\s+/).includes(name))
export function button(root, label) {
  const found = findAll(root, node => node.tag === 'button' && textOf(node).trim() === label)
  assert.ok(found.length, `找不到按钮：${label}`)
  return found[0]
}
export const settle = async () => { for (let i = 0; i < 6; i++) { await new Promise(done => setImmediate(done)); await Vue.nextTick() } }
export async function click(root, label) { button(root, label).props.onClick({ currentTarget: null }); await settle() }
export async function press(node) { node.props.onClick({ currentTarget: null }); await settle() }
/** Type into a field found by its aria-label, as v-model's input listener sees it. */
export async function input(root, label, value) {
  const field = byLabel(root, label)
  assert.ok(field, `找不到输入项：${label}`)
  field.value = value
  const event = { target: field }
  field.props.onInput?.(event)
  field.props.onChange?.(event)
  for (const listener of [...(field.listeners.input || []), ...(field.listeners.change || [])]) listener(event)
  await settle()
}
export async function enter(root, label) { byLabel(root, label).props.onKeydown({ key: 'Enter', preventDefault() {} }); await settle() }

/** Mount the page with `props` (api, writes, focusId); events land in `events`. */
export function mountPage(props) {
  const node = (tag, text = '') => Vue.markRaw({
    tag, text, children: [], props: {}, parent: null, value: '', checked: false, listeners: {},
    focus() {}, click() { this.props.onClick?.({}) },
    addEventListener(type, listener) { (this.listeners[type] ||= []).push(listener) },
    removeEventListener(type, listener) { this.listeners[type] = (this.listeners[type] || []).filter(value => value !== listener) },
  })
  const renderer = Vue.createRenderer({
    createElement: tag => node(tag), createText: text => node('#text', text), createComment: text => node('#comment', text),
    insert(child, parent, anchor = null) {
      if (child.parent) child.parent.children.splice(child.parent.children.indexOf(child), 1)
      const at = anchor ? parent.children.indexOf(anchor) : -1
      parent.children.splice(at < 0 ? parent.children.length : at, 0, child); child.parent = parent
    },
    remove(child) { if (child.parent) child.parent.children.splice(child.parent.children.indexOf(child), 1); child.parent = null },
    setText(child, text) { child.text = text },
    setElementText(child, text) { child.text = text; child.children = [] },
    patchProp(child, name, _previous, value) { child.props[name] = value; if (name === 'value') child.value = value },
    parentNode: child => child.parent,
    nextSibling: child => child.parent?.children[child.parent.children.indexOf(child) + 1] ?? null,
  })
  const events = { notify: [], openSource: [] }
  const state = Vue.reactive({ focusId: props.focusId ?? '' })
  const app = renderer.createApp({ render: () => Vue.h(loaded.MemorySettings, { ...props, focusId: state.focusId,
    onNotify: message => events.notify.push(message), onOpenSource: id => events.openSource.push(id) }) })
  app.config.warnHandler = message => { throw new Error(`Unexpected Vue warning: ${message}`) }
  const root = node('root')
  app.mount(root)
  return { root, events, focus: async id => { state.focusId = id; await settle() }, unmount: () => app.unmount() }
}
