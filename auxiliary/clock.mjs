// The plugin's "now" for auxiliary accounting: which day a request is recorded on, today's usage
// against the daily limit, and when a postponed extraction resumes. Production uses the real time.
// Tests inject a clock: `config.now` (a function returning a Date or epoch ms) in process, or
// `config.nowFile` for a Host started from a JSON overlay: a file `{ "offsetMs": n }` added to the
// real time, read on every call (missing or unreadable counts as no offset).
import { readFileSync } from 'node:fs'

/** @returns {() => Date} */
export function clockOf(config = {}) {
  if (typeof config.now === 'function') return () => new Date(config.now())
  if (typeof config.nowFile === 'string') {
    return () => {
      let offset = 0
      try { offset = Number(JSON.parse(readFileSync(config.nowFile, 'utf8')).offsetMs) || 0 } catch {}
      return new Date(Date.now() + offset)
    }
  }
  return () => new Date()
}
