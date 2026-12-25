// Mounts the long-term memory page as a plain Vue application. The DeepSeek Harness
// settings section uses this; the custom element (element.js) remains for other carriers.
import { createApp, h } from 'vue'
import MemorySettings from './MemorySettings.vue'
import { createApi } from './api.js'
import { createWrites } from './writes.js'

/**
 * Render the page into `container` and return its write tracker and disposer.
 * `onNotify` receives the page's messages (saved, conflict, failure); `onOpenSource`
 * receives the source session id when the carrier can open it.
 *
 * @param {Element} container
 * @param {{ focusId?: string, onNotify?: (message: string) => void, onOpenSource?: (id: string) => void }} [options]
 */
export function mountMemorySettings(container, { focusId = '', onNotify = () => {}, onOpenSource = () => {} } = {}) {
  const controller = new AbortController()
  const writes = createWrites()
  const api = createApi({ signal: controller.signal })
  const app = createApp({
    render: () => h(MemorySettings, { api, writes, focusId, onNotify, onOpenSource }),
  })
  app.mount(container)
  return {
    unmount() {
      controller.abort()
      app.unmount()
    },
  }
}
