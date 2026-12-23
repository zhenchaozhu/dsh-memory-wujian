<script setup>
// 记忆整理: the automatic consolidation switch and the daily time, the latest run's time and result,
// a run started by hand, and the run records, all as the plugin recorded them. While a run is going
// the panel reads the records again every `pollMs` and tells the page (`finished`) when it ends,
// so the page reads the usage again.
// Whether a run can ask the model comes from the plugin status description, read again whenever the
// page's settings change (a saved model route, the usage after a run): without it a run still starts
// and does the two steps that need no model, which the panel says.
// “预览下一次” shows what the next run's steps 1 and 2 would archive and where a duplicate goes,
// as the plugin works it out without writing; steps 3 and 4 are only named.
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { REASON_LABELS, RUN_STATUS_LABELS, TRIGGER_LABELS, durabilityLabel, localTime, modelHint, runCounts } from './format.js'
import { useConfigForm } from './config-form.js'

const props = defineProps({ api: { type: Object, required: true }, writes: { type: Object, required: true }, pollMs: { type: Number, default: 2000 },
  settings: { type: Object, default: null } })
const emit = defineEmits(['notify', 'failed', 'finished', 'saved'])
// `saveError`: a refused save of the switch or the time; `error`: the run records could not be read.
const { draft, error: saveError, busy, field, dirty, save } = useConfigForm(props, emit)
const runs = ref(null), error = ref(''), starting = ref(false), shown = ref(false), hint = ref('')
// The plugin's preview of the next run (steps 1 and 2 worked out, 3 and 4 named); a run going makes it stale.
const preview = ref(null), previewing = ref(false)
let removed = false, timer = null, asked = 0

// The hint is advice only: a status read that fails leaves it out rather than blocking the panel.
async function readAccess() {
  const turn = ++asked
  try {
    const status = await props.api.status()
    if (!removed && turn === asked) hint.value = modelHint(status?.consolidation)
  } catch { if (!removed && turn === asked) hint.value = '' }
}
watch(() => props.settings, readAccess)

const latest = computed(() => runs.value?.[0])
const running = computed(() => starting.value || latest.value?.status === 'running')
const summary = computed(() => latest.value ? `上次整理：${localTime(latest.value.startedAt)} · ${RUN_STATUS_LABELS[latest.value.status] ?? latest.value.status}` : '还没有整理过')
const hasSchedule = computed(() => props.settings && 'autoConsolidation' in props.settings && 'consolidationTime' in props.settings)
const autoHelp = computed(() => field('autoConsolidation') ? '' : '关闭后只在点“立即整理”时整理')

async function load() {
  clearTimeout(timer)
  const before = latest.value
  try {
    const found = await props.api.runs()
    if (removed) return
    runs.value = found; error.value = ''
    if (before?.status === 'running' && found.find(run => run.id === before.id)?.status !== 'running') emit('finished')
  } catch (problem) {
    if (removed || problem?.name === 'AbortError') return
    if (problem?.status === 503) return emit('failed', problem)
    error.value = '无法读取整理记录：' + (problem?.message || problem)
  }
  if (!removed && latest.value?.status === 'running') { preview.value = null; timer = setTimeout(load, props.pollMs) }
}
// A read: it writes nothing, so it is not tracked as a write.
async function showPreview() {
  previewing.value = true
  try {
    const found = await props.api.previewConsolidation()
    if (!removed) { preview.value = found; error.value = '' }
  } catch (problem) {
    if (removed || problem?.name === 'AbortError') return
    preview.value = null
    // Another trigger's run is going: show it as in progress.
    if (problem?.status === 409) { emit('notify', '记忆整理正在进行中，结束后再预览'); await load() }
    else if (problem?.status === 503) emit('failed', problem)
    else error.value = '无法预览下一次整理：' + (problem?.message || problem)
  } finally { previewing.value = false }
}
async function start() {
  starting.value = true
  preview.value = null
  try {
    await props.writes.track(props.api.consolidate())
    if (!removed) emit('notify', '已开始整理')
  } catch (problem) {
    if (removed) return
    // Another trigger's run is going: show it as in progress.
    if (problem?.status === 409) emit('notify', '记忆整理正在进行中')
    else emit('failed', problem)
  }
  await load()
  starting.value = false
}
onMounted(() => { load(); readAccess() })
onUnmounted(() => { removed = true; clearTimeout(timer) })
const count = value => value ?? '—'
const value = event => event.target.value
</script>
<template>
  <section class="jzt-mem-card">
    <div class="jzt-mem-card-head">
      <h3 class="jzt-mem-card-title">记忆整理</h3>
      <span class="jzt-mem-hint">{{ runs ? summary : '正在读取整理记录…' }}</span>
    </div>
    <p class="jzt-mem-hint">合并重复的记忆、归档过期的临时事项，把新记忆归入领域和主题；30 天没读过或启用中超过 256 条时，最少使用的会被归档（核心偏好除外）。归档的条目保留 30 天后删除，可在“已归档”里恢复；你亲手写的条目不会被改写。</p>
    <p v-if="hint" class="jzt-mem-hint">{{ hint }}</p>
    <p v-if="error" class="jzt-mem-unavailable" role="alert">{{ error }}</p>
    <template v-if="hasSchedule">
      <div class="jzt-mem-setting">
        <div class="jzt-mem-inline">
          <span>自动整理</span>
          <button type="button" role="switch" aria-label="自动整理" class="jzt-mem-switch" :class="{ 'jzt-mem-on': field('autoConsolidation') }"
            :aria-checked="String(field('autoConsolidation'))" @click="draft.autoConsolidation = !field('autoConsolidation')"><span class="jzt-mem-knob"></span></button>
          <label class="jzt-mem-inline">每日时间（工作台时区）
            <input class="jzt-mem-input" type="time" aria-label="每日时间" :value="field('consolidationTime')" @input="draft.consolidationTime = value($event)"/>
          </label>
        </div>
        <button type="button" class="jzt-mem-primary" :disabled="!dirty || busy" @click="save">保存配置</button>
      </div>
      <p v-if="autoHelp" class="jzt-mem-hint">{{ autoHelp }}</p>
      <p v-if="saveError" class="jzt-mem-conflict" role="alert">{{ saveError }}</p>
    </template>
    <div class="jzt-mem-setting">
      <p class="jzt-mem-meta">{{ latest ? runCounts(latest) : '' }}<span v-if="latest?.error"> · {{ latest.error }}</span></p>
      <div class="jzt-mem-buttons">
        <button type="button" class="jzt-mem-text-button" :disabled="!runs?.length" @click="shown = !shown">{{ shown ? '收起整理记录' : '整理记录' }}</button>
        <button type="button" class="jzt-mem-text-button" :disabled="running || previewing" @click="showPreview">{{ previewing ? '预览中…' : '预览下一次' }}</button>
        <button type="button" class="jzt-mem-primary" :disabled="running" @click="start">{{ running ? '整理中…' : '立即整理' }}</button>
      </div>
    </div>
    <div v-if="preview" class="jzt-mem-preview">
      <p class="jzt-mem-meta">下一次整理预览：检查 {{ preview.checked }} 条 · {{ REASON_LABELS.exact }} {{ preview.counts.exact }} · {{ REASON_LABELS.expired }} {{ preview.counts.expired }} · {{ REASON_LABELS.unused }} {{ preview.counts.unused }} · {{ REASON_LABELS.overflow }} {{ preview.counts.overflow }}（只试算，不写入）</p>
      <ul v-if="preview.items.length" class="jzt-mem-list">
        <li v-for="entry in preview.items" :key="entry.id" class="jzt-mem-preview-item">
          <span class="jzt-mem-content">{{ entry.item.content }}</span>
          <span class="jzt-mem-meta">{{ REASON_LABELS[entry.reason] ?? entry.reason }} · {{ entry.target ? `合并到：${entry.target.content}` : durabilityLabel(entry.item) }}</span>
        </li>
      </ul>
      <p v-else class="jzt-mem-hint">精确去重和过期归档没有要归档的条目。</p>
      <p v-for="step in preview.modelSteps" :key="step.reason" class="jzt-mem-hint">{{ step.label }}：{{ step.note }}</p>
    </div>
    <ul v-if="shown && runs?.length" class="jzt-mem-list">
      <li v-for="run in runs" :key="run.id" class="jzt-mem-run">
        <div class="jzt-mem-meta">
          <span>开始 {{ localTime(run.startedAt) }}</span><span>结束 {{ run.endedAt ? localTime(run.endedAt) : '—' }}</span>
          <span>触发：{{ TRIGGER_LABELS[run.trigger] ?? run.trigger }}</span><span>状态：{{ RUN_STATUS_LABELS[run.status] ?? run.status }}</span>
          <span>检查 {{ count(run.checked) }} 条</span>
        </div>
        <div class="jzt-mem-meta">{{ runCounts(run) }}</div>
        <div class="jzt-mem-meta">
          <span>输入 token：未命中缓存 {{ count(run.usage?.promptTokensNoCache) }} · 命中缓存 {{ count(run.usage?.promptTokensCached) }}</span>
          <span>输出 token：回答 {{ count(run.usage?.completionTokens) }} · 思考 {{ count(run.usage?.reasoningTokens) }}</span>
        </div>
        <p v-if="run.error" class="jzt-mem-hint">错误：{{ run.error }}</p>
      </li>
    </ul>
  </section>
</template>
