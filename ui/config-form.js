// One card's part of the local configuration (记忆整理, 模型, 高级): what the user typed, by field, over the
// saved settings. A save sends only the fields this card's user changed and the plugin checks them;
// a refused change shows the plugin's own message.
import { computed, reactive, ref } from 'vue'

const text = value => value === null || value === undefined ? '' : String(value)
const blank = value => value.trim() === '' ? null : value.trim()
const number = value => value.trim() === '' ? null : Number(value)

/** The saved settings as the form fields show them. */
function savedFields(settings) {
  const { provider, model, dailyLimit, idleMs, consolidationWindow: window, autoConsolidation, consolidationTime } = settings
  return { provider: text(provider), model: text(model), dailyLimit: text(dailyLimit), idle: idleMs == null ? '' : String(idleMs / 1000),
    start: window?.start ?? '', end: window?.end ?? '', weekends: !!window?.weekends,
    autoConsolidation: autoConsolidation !== false, consolidationTime: text(consolidationTime) }
}

/**
 * `props`: `{ settings, api, writes }`; `emit`: `saved` with the plugin's settings, `notify`, and
 * `failed` for a 503. `held` is true while the form holds unsaved input or a refused save's message.
 */
export function useConfigForm(props, emit) {
  const draft = reactive({}), error = ref(''), busy = ref(false)
  const saved = computed(() => savedFields(props.settings ?? {}))
  const field = key => key in draft ? draft[key] : saved.value[key]
  const dirty = computed(() => Object.keys(draft).length > 0)
  const held = computed(() => dirty.value || !!error.value)

  function change() {
    const out = {}, touched = (...keys) => keys.some(key => key in draft)
    if (touched('provider', 'model')) Object.assign(out, { provider: blank(field('provider')), model: blank(field('model')) })
    if (touched('dailyLimit')) out.dailyLimit = number(field('dailyLimit'))
    if (touched('idle')) { const seconds = number(field('idle')); out.idleMs = seconds === null ? null : Math.round(seconds * 1000) }
    if (touched('start', 'end', 'weekends')) out.consolidationWindow = { start: field('start'), end: field('end'), weekends: field('weekends') }
    if (touched('autoConsolidation')) out.autoConsolidation = field('autoConsolidation')
    if (touched('consolidationTime')) out.consolidationTime = field('consolidationTime')
    return out
  }
  // `sent`: the typed fields this write carries, with the values sent. Once saved, a field still
  // holding that value shows the saved value again; one typed into meanwhile keeps the new input.
  async function write(body, message, sent) {
    busy.value = true
    try {
      const next = await props.writes.track(props.api.saveSettings(body))
      for (const [key, value] of Object.entries(sent)) if (key in draft && draft[key] === value) delete draft[key]
      error.value = ''
      emit('saved', next)
      emit('notify', message)
    } catch (problem) {
      if (problem?.status === 503) emit('failed', problem)
      else error.value = problem?.message || String(problem)
    } finally { busy.value = false }
  }
  const save = () => write(change(), '配置已保存', { ...draft })
  return { draft, error, busy, field, dirty, held, save }
}
