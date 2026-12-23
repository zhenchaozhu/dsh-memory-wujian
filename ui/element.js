// <jzt-memory-settings>: the settings page as a custom element without a shadow root, so it
// inherits the client's CSS variables. The client talks to it only through the `focus-id`
// attribute, the `notify` and `open-source` events, and the two write-state methods.
import { defineCustomElement, h, onUnmounted, useHost } from 'vue'
import MemorySettings from './MemorySettings.vue'
import { createApi } from './api.js'
import { createWrites } from './writes.js'
import './memory-settings.css'

export const TAG = 'jzt-memory-settings'

const Page = defineCustomElement({
  props: { focusId: String },
  emits: ['notify', 'open-source'],
  setup(props, { emit }) {
    const host = useHost(), controller = new AbortController()
    host._writes = createWrites()
    // Removing the element (leaving the page, switching account) cancels its reads; writes
    // already sent stay tracked so waitForWrites still covers them.
    onUnmounted(() => controller.abort())
    const api = createApi({ signal: controller.signal })
    return () => h(MemorySettings, { api, writes: host._writes, focusId: props.focusId ?? '',
      onNotify: message => emit('notify', message), onOpenSource: id => emit('open-source', id) })
  },
}, { shadowRoot: false })

export class MemorySettingsElement extends Page {
  /** Whether a write is still waiting for the plugin's answer. */
  hasPendingWrites() { return this._writes?.pending() ?? false }
  /** Resolves once every write started so far has been answered (or cancelled). */
  waitForWrites() { return this._writes?.settled() ?? Promise.resolve() }
}

if (!customElements.get(TAG)) customElements.define(TAG, MemorySettingsElement)
