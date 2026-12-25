<script setup>
// The "待确认" view: what automatic extraction wanted to write over an item the user confirmed,
// side by side with that item. The user keeps the original or replaces it with the new content;
// until then the plugin brings neither the new content into a prompt nor into a search.
import { onMounted, onUnmounted, reactive, ref } from 'vue'
import { durabilityLabel, scopeLabel } from './format.js'

const props = defineProps({ api: { type: Object, required: true }, writes: { type: Object, required: true } })
// `count`: how many there are, after every read (the tab's count and the page's notice).
const emit = defineEmits(['notify', 'failed', 'open-source', 'count'])
const CONFLICT = '原记忆已在别处修改，已刷新为最新内容，请重新选择。'
const GONE = '这条待确认的记忆已处理或原记忆已删除'
const entries = ref(null), error = ref(''), busy = reactive(new Set())
let removed = false

async function load() {
  try {
    const found = await props.api.pending()
    if (!removed) { entries.value = found; error.value = ''; emit('count', found.length) }
  } catch (problem) {
    if (removed || problem?.name === 'AbortError') return
    if (problem?.status === 503) emit('failed', problem)
    else error.value = '无法读取待确认的记忆：' + (problem?.message || problem)
  }
}
async function resolve(entry, choice) {
  busy.add(entry.pending.id)
  try {
    // The original's version as shown: a change made elsewhere since then answers 409.
    await props.writes.track(props.api.resolvePending(entry.pending.id, choice, entry.original?.version ?? entry.pending.version))
    if (!removed) emit('notify', choice === 'keep' ? (entry.original ? '已保留原记忆' : '已丢弃候选') : '已改用新内容')
  } catch (problem) {
    if (removed) return
    if (problem?.status === 409) emit('notify', CONFLICT)
    else if (problem?.status === 404) emit('notify', GONE)
    else emit('failed', problem)
  } finally { busy.delete(entry.pending.id) }
  await load()
}
onMounted(load)
onUnmounted(() => { removed = true })
const meta = item => [scopeLabel(item), durabilityLabel(item)].join(' · ')
</script>
<template>
  <p v-if="error" class="jzt-mem-unavailable" role="alert">{{ error }}</p>
  <p v-else-if="!entries" class="jzt-mem-hint">正在读取待确认的记忆…</p>
  <ul v-else-if="entries.length" class="jzt-mem-list">
    <li v-for="entry in entries" :key="entry.pending.id" class="jzt-mem-pair">
      <p v-if="entry.original" class="jzt-mem-hint">自动记住的新内容与你确认过的一条记忆不一致。选择之前，两者都不会改动，新内容也不会被助手使用。</p>
      <div class="jzt-mem-columns">
        <div class="jzt-mem-side">
          <span class="jzt-mem-side-title">原记忆</span>
          <strong class="jzt-mem-content" :title="entry.original?.content ?? '原记忆已在凭据清理时移除'">{{ entry.original?.content ?? '原记忆已在凭据清理时移除' }}</strong>
          <span v-if="entry.original" class="jzt-mem-meta">{{ meta(entry.original) }}</span>
        </div>
        <div class="jzt-mem-side">
          <span class="jzt-mem-side-title">新内容</span>
          <strong class="jzt-mem-content" :title="entry.pending.content">{{ entry.pending.content }}</strong>
          <span class="jzt-mem-meta">{{ meta(entry.pending) }}</span>
          <button v-if="entry.pending.source" type="button" class="jzt-mem-link" @click="emit('open-source', entry.pending.source)">来源会话</button>
        </div>
      </div>
      <div class="jzt-mem-buttons">
        <button type="button" class="jzt-mem-secondary" :disabled="busy.has(entry.pending.id)" @click="resolve(entry, 'keep')">{{ entry.original ? '保留原记忆' : '丢弃候选' }}</button>
        <button type="button" class="jzt-mem-primary" :disabled="busy.has(entry.pending.id)" @click="resolve(entry, 'replace')">{{ entry.original ? '改用新内容' : '确认启用' }}</button>
      </div>
    </li>
  </ul>
  <p v-else class="jzt-mem-empty">没有待确认的记忆</p>
</template>
