<script setup>
// The long-term memory settings page in two tabs: 记忆 (the items, MemoryTab.vue), shown first, and 设置
// (the switch and mode, consolidation, models, usage and the rest of the local configuration,
// SettingsTab.vue). A tab left keeps its state (KeepAlive), so unsaved input survives switching.
// The page shows only what the plugin confirmed; every write is tracked in `writes` until the plugin
// answers, so the client can wait for it before creating a session. A 503 from any part (plugin not
// loaded, migration failed) turns the whole page into the "记忆插件不可用" notice.
import { KeepAlive, onUnmounted, ref, watch } from 'vue'
import MemoryTab from './MemoryTab.vue'
import MemoryPreview from './MemoryPreview.vue'
import SettingsTab from './SettingsTab.vue'

const props = defineProps({
  api: { type: Object, required: true },
  writes: { type: Object, required: true },
  focusId: { type: String, default: '' },
  saveFile: { type: Function, default: null },
  // How often a running consolidation's records are read again.
  pollMs: { type: Number, default: 2000 },
})
const emit = defineEmits(['notify', 'open-source'])
const TABS = { memory: '记忆', settings: '设置' }

const phase = ref('loading'), reason = ref(''), settings = ref({ enabled: true, mode: 'auto' }), page = ref('memory')
let removed = false

const notify = message => { if (!removed) emit('notify', message) }
function unavailable(error) { phase.value = 'unavailable'; reason.value = error?.message || String(error) }
function failed(error) {
  if (removed || error?.name === 'AbortError') return
  if (error?.status === 503) unavailable(error)
  else notify(error?.message || String(error))
}
async function start() {
  try {
    settings.value = await props.api.settings()
    if (!removed) phase.value = 'ready'
  } catch (error) { if (!removed && error?.name !== 'AbortError') unavailable(error) }
}
// After a consolidation run the usage, the items and the archived ones have moved.
const revision = ref(0)
const previewing = ref(false)
function finished() {
  revision.value++
  props.api.settings().then(value => { if (!removed) settings.value = value }, failed)
}
watch(() => props.focusId, id => { if (id) page.value = 'memory' })
onUnmounted(() => { removed = true })
start()
</script>
<template>
  <div class="jzt-mem-page">
    <div v-if="phase === 'unavailable'" class="jzt-mem-unavailable" role="alert">
      <strong>记忆插件不可用</strong>
      <p>{{ reason }}</p>
    </div>
    <p v-else-if="phase === 'loading'" class="jzt-mem-hint">正在读取长期记忆…</p>
    <template v-else>
      <div class="jzt-mem-header">
        <div><h2 class="jzt-mem-title">长期记忆</h2><p class="jzt-mem-hint">查看和管理小智跨会话记住的内容。</p></div>
        <button type="button" class="jzt-mem-secondary" :aria-expanded="String(previewing)" @click="previewing = !previewing">预览记忆</button>
      </div>
      <MemoryPreview v-if="previewing" :api="api" :key="`${settings.enabled}-${revision}`" @failed="failed"/>
      <div class="jzt-mem-tabs" role="tablist" aria-label="长期记忆页面">
        <button v-for="(label, key) in TABS" :key="key" type="button" role="tab" class="jzt-mem-tab" :class="{ 'jzt-mem-tab-on': page === key }"
          :aria-selected="String(page === key)" @click="page = key">{{ label }}</button>
      </div>
      <KeepAlive>
        <MemoryTab v-if="page === 'memory'" key="memory" :api="api" :writes="writes" :focus-id="focusId" :save-file="saveFile" :revision="revision"
          @notify="notify" @failed="failed" @open-source="id => emit('open-source', id)"/>
        <SettingsTab v-else key="settings" :settings="settings" :api="api" :writes="writes" :poll-ms="pollMs"
          @notify="notify" @failed="failed" @saved="next => { settings = next }" @finished="finished"/>
      </KeepAlive>
    </template>
  </div>
</template>
