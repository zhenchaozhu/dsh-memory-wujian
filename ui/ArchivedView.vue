<script setup>
// The "已归档" view: items consolidation took out, with the reason and the item each was merged
// into. Restoring one makes it active again and pinned, so consolidation leaves it alone. Each is kept
// 30 days from its archive time (the plugin's deleteAt); one close to it shows the days left, counted at the read.
import { onMounted, onUnmounted, reactive, ref } from 'vue'
import { ARCHIVE_RETENTION_DAYS, REASON_LABELS, capWarning, localTime, remainingLabel } from './format.js'

const props = defineProps({ api: { type: Object, required: true }, writes: { type: Object, required: true } })
// `count`: after every read, how many are archived, how many items the 记忆 view has and 条目上限's warning ('' at or below it).
const emit = defineEmits(['notify', 'failed', 'count'])
const entries = ref(null), contents = ref({}), error = ref(''), busy = reactive(new Set()), readAt = ref(Date.now())
// The purge runs as a step of consolidation only: with automatic consolidation off, an item past its
// deleteAt stays until the next run, so no countdown is shown.
const autoOff = ref(false)
let removed = false

async function load() {
  try {
    // The list gives the content of the items archived ones were merged into. A failed settings read
    // only leaves the countdown on, as when automatic consolidation is on.
    const [archived, page, settings] = await Promise.all([props.api.archived(), props.api.list({}),
      props.api.settings().catch(problem => { if (problem?.status === 503 || problem?.name === 'AbortError') throw problem; return null })])
    if (removed) return
    contents.value = Object.fromEntries([...archived.map(entry => entry.item), ...page.items].map(item => [item.id, item.content]))
    autoOff.value = settings?.autoConsolidation === false
    entries.value = archived; readAt.value = Date.now(); error.value = ''
    emit('count', { archived: archived.length, memory: page.items.length, capWarning: capWarning(page) })
  } catch (problem) {
    if (removed || problem?.name === 'AbortError') return
    if (problem?.status === 503) emit('failed', problem)
    else error.value = '无法读取已归档的记忆：' + (problem?.message || problem)
  }
}
async function restore(entry) {
  busy.add(entry.id)
  try {
    await props.writes.track(props.api.restore(entry.id))
    if (!removed) emit('notify', '已恢复，可在“记忆”中查看')
  } catch (problem) {
    if (!removed) emit('failed', problem)
  } finally { busy.delete(entry.id) }
  await load()
}
onMounted(load)
onUnmounted(() => { removed = true })
function destination(entry) {
  if (!entry.targetId) return '没有合并去向'
  const content = contents.value[entry.targetId]
  return content ? `合并到：${content}` : '合并到的条目已不在记忆中'
}
</script>
<template>
  <p v-if="error" class="jzt-mem-unavailable" role="alert">{{ error }}</p>
  <p v-else-if="!entries" class="jzt-mem-hint">正在读取已归档的记忆…</p>
  <template v-else-if="entries.length">
    <p v-if="autoOff" class="jzt-mem-hint">自动整理已关闭，超过 {{ ARCHIVE_RETENTION_DAYS }} 天的归档会在下次整理时删除，删除后不能再恢复。</p>
    <p v-else class="jzt-mem-hint">已归档保留 {{ ARCHIVE_RETENTION_DAYS }} 天，到期后删除，不能再恢复。</p>
    <ul class="jzt-mem-list">
      <li v-for="entry in entries" :key="entry.id" class="jzt-mem-archived">
        <div class="jzt-mem-item-body">
          <strong class="jzt-mem-content" :title="entry.item.content">{{ entry.item.content }}</strong>
          <div class="jzt-mem-badges">
            <span class="jzt-mem-badge">{{ REASON_LABELS[entry.reason] ?? entry.reason }}</span>
            <span v-if="!autoOff && remainingLabel(entry.deleteAt, readAt)" class="jzt-mem-badge jzt-mem-badge-warn">{{ remainingLabel(entry.deleteAt, readAt) }}</span>
          </div>
          <div class="jzt-mem-meta"><span class="jzt-mem-scope" :title="destination(entry)">{{ destination(entry) }}</span><span>归档于 {{ localTime(entry.archivedAt) }}</span></div>
        </div>
        <div class="jzt-mem-item-actions">
          <button type="button" class="jzt-mem-text-button" :disabled="busy.has(entry.id)" @click="restore(entry)">恢复</button>
        </div>
      </li>
    </ul>
  </template>
  <p v-else class="jzt-mem-empty">没有已归档的记忆</p>
</template>
