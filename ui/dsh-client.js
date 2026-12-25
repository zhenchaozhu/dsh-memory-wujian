// DeepSeek Harness Client plugin: exposes the long-term memory page as a Settings section.
// The page itself is the existing Vue app (mount.js); this bundle owns the slot and theme mapping.
import * as React from 'react'
import { mountMemorySettings } from './mount.js'
import css from './memory-settings.css?raw'
import theme from './dsh-theme.css?raw'

const LABEL_NAMESPACE = 'dsh-memory-wujian'
const zh = { nav: '长期记忆' }
const en = { nav: 'Long-term memory' }

/** The settings navigation glyph: a bookmark, matching the plugin's saved-memory icon. */
function MemoryIcon({ size = 16, active = false }) {
  return React.createElement('svg',
    { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
      strokeWidth: active ? 1.9 : 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
    React.createElement('path', { d: 'M18.5 21l-6.5-4.6L5.5 21V5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2z' }),
    React.createElement('path', { d: 'M9 8.5h6' }))
}

export const inject = ['slots', 'locale', 'uiWorkspace']

export function apply(ctx) {
  ctx.effect(() => ctx.locale.register(LABEL_NAMESPACE, { zh, en }), 'dsh-memory-wujian: labels')
  const t = ctx.locale.bind(LABEL_NAMESPACE)

  /** The `settings.section` content: the Vue page, plus its notice line. */
  function MemorySection({ close }) {
    const host = React.useRef(null)
    const [notice, setNotice] = React.useState(null)
    const closeRef = React.useRef(close)
    closeRef.current = close

    const show = (text, kind = 'info') => setNotice({ kind, text })
    // "来源会话" opens the session that produced the memory, then leaves Settings.
    const openSource = id => {
      // Older memories may carry a human-readable source label instead of a session id.
      if (typeof id !== 'string' || !/^[\w-][\w.-]*$/.test(id)) {
        show('这条记忆没有可打开的来源会话。', 'error')
        return
      }
      const workspace = typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : undefined
      if (!workspace || typeof workspace.openSession !== 'function') {
        show('无法打开来源会话。', 'error')
        return
      }
      try {
        workspace.openSession(id)
        closeRef.current?.()
      } catch (error) {
        console.error('[dsh-memory-wujian] open source session failed', error)
        show('无法打开来源会话：' + (error?.message ?? error), 'error')
      }
    }

    React.useEffect(() => {
      if (!host.current) return undefined
      const mounted = mountMemorySettings(host.current, {
        onNotify: text => show(text),
        onOpenSource: openSource,
      })
      return () => mounted.unmount()
    }, [])
    React.useEffect(() => {
      if (!notice || notice.kind === 'error') return undefined
      const timer = setTimeout(() => setNotice(current => current === notice ? null : current), 6000)
      return () => clearTimeout(timer)
    }, [notice])

    return React.createElement('div', { className: 'jzt-mem-dsh' },
      React.createElement('style', null, css + '\n' + theme),
      notice ? React.createElement('div', {
        className: 'jzt-mem-dsh-notice' + (notice.kind === 'error' ? ' jzt-mem-dsh-notice-error' : ''),
        role: notice.kind === 'error' ? 'alert' : 'status',
      },
        React.createElement('span', null, notice.text),
        React.createElement('button', { type: 'button', className: 'jzt-mem-dsh-notice-close', 'aria-label': '关闭提示',
          onClick: () => setNotice(null) }, '×'),
      ) : null,
      React.createElement('div', { ref: host, className: 'jzt-mem-theme' }))
  }

  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: LABEL_NAMESPACE,
    order: 500,
    label: () => t('nav'),
  }, MemorySection))
  ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
    name: 'settings.section.icon',
    id: LABEL_NAMESPACE,
    order: 500,
  }, MemoryIcon))
}
