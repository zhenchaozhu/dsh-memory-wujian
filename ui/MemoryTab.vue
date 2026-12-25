<script setup>
// The 记忆 tab, top to bottom: 搜索记忆 (the plugin's search, sent once typing pauses for 300 ms or on
// Enter), 记忆列表, whose title row switches between the views 记忆 / 待确认 / 已归档 and shows how
// many each has, and 添加记忆 (MemoryComposer.vue). The counts are read when the tab first appears (the items from the 记忆 view's own
// list, 待确认 and 已归档 once each), then whenever a view reads its items again; a failed read (other
// than 503) only leaves that count out. `revision` changing (a consolidation run ended) reads the
// 记忆 view and the 已归档 count again. Reads carry the element's cancel signal (api.js). While the account's active
// items are past 条目上限 the card shows a warning at its top, from the latest list the 记忆 or 已归档 view read.
import { onUnmounted, ref, watch } from 'vue'
import MemoryList from './MemoryList.vue'
import PendingView from './PendingView.vue'
import ArchivedView from './ArchivedView.vue'
import MemoryComposer from './MemoryComposer.vue'

const props = defineProps({
  api: { type: Object, required: true },
  writes: { type: Object, required: true },
  focusId: { type: String, default: '' },
  saveFile: { type: Function, default: null },
  revision: { type: Number, default: 0 },
})
const emit = defineEmits(['notify', 'failed', 'open-source'])
const VIEWS = { memory: '记忆', pending: '待确认', archived: '已归档' }
const PAUSE_MS = 300
const current = ref('memory'), focus = ref(props.focusId)
const counts = ref({ memory: null, pending: null, archived: null })
const typed = ref(''), query = ref(''), warning = ref('')
let removed = false, timer = null
onUnmounted(() => { removed = true; clearTimeout(timer) })
watch(() => props.focusId, id => { if (id) { focus.value = id; current.value = 'memory' } })

const set = (key, value) => { if (!removed) counts.value = { ...counts.value, [key]: value } }
const quiet = error => { if (!removed && error?.name !== 'AbortError' && error?.status === 503) emit('failed', error) }
const countArchived = () => props.api.archived().then(items => set('archived', items.length), quiet)
props.api.pending().then(items => set('pending', items.length), quiet)
countArchived()
watch(() => props.revision, countArchived)
// A searched or filtered list is not the whole: after a write, count all items on their own.
function listed({ count, filtered, changed, capWarning: text }) {
  if (!removed) warning.value = text
  if (!filtered) set('memory', count)
  else if (changed || counts.value.memory === null) props.api.list({}).then(page => set('memory', page.items.length), quiet)
}
function archivedCount(value) {
  set('archived', value.archived); set('memory', value.memory)
  if (!removed) warning.value = value.capWarning
}

function search() {
  clearTimeout(timer); timer = null
  query.value = typed.value.trim()
  current.value = 'memory'
}
function input(event) {
  typed.value = event.target.value
  clearTimeout(timer)
  timer = setTimeout(search, PAUSE_MS)
}
function keydown(event) { if (event.key === 'Enter') { event.preventDefault(); search() } }
// A new item was added: show the 记忆 view, read again (a view just shown reads on its own).
const added = ref(0)
function created() {
  if (current.value === 'memory') added.value++
  else current.value = 'memory'
}
const relay = { onNotify: message => emit('notify', message), onFailed: error => emit('failed', error), onOpenSource: id => emit('open-source', id) }
</script>
<template>
  <section class="jzt-mem-card jzt-mem-search-card">
    <div class="jzt-mem-card-head">
      <h3 class="jzt-mem-card-title">搜索记忆</h3>
    </div>
    <input class="jzt-mem-input jzt-mem-search" type="search" aria-label="搜索记忆" placeholder="输入关键词，停顿后自动查找" :value="typed" @input="input" @keydown="keydown"/>
  </section>
  <section class="jzt-mem-card">
    <div class="jzt-mem-card-head">
      <h3 class="jzt-mem-card-title">记忆列表</h3>
      <div class="jzt-mem-segments" role="tablist" aria-label="记忆视图">
        <button v-for="(label, key) in VIEWS" :key="key" type="button" role="tab" class="jzt-mem-segment" :class="{ 'jzt-mem-segment-on': current === key }"
          :aria-selected="String(current === key)" @click="current = key"><span class="jzt-mem-tab-label">{{ label }}</span><span v-if="counts[key] !== null"
          class="jzt-mem-count" :class="{ 'jzt-mem-count-warn': key === 'pending' && counts.pending > 0 }" :aria-label="`${counts[key]} 条`">{{ counts[key] }}</span></button>
      </div>
    </div>
    <p v-if="warning" class="jzt-mem-cap-warning" role="status">{{ warning }}</p>
    <MemoryList v-if="current === 'memory'" :api="api" :writes="writes" :focus-id="focus" :save-file="saveFile" :query="query" :revision="revision + added"
      v-bind="relay" @focused="focus = ''" @listed="listed"/>
    <PendingView v-else-if="current === 'pending'" :api="api" :writes="writes" v-bind="relay" @count="value => set('pending', value)"/>
    <ArchivedView v-else :api="api" :writes="writes" @notify="relay.onNotify" @failed="relay.onFailed"
      @count="archivedCount"/>
  </section>
  <MemoryComposer :api="api" :writes="writes" @notify="relay.onNotify" @failed="relay.onFailed" @created="created"/>
</template>
