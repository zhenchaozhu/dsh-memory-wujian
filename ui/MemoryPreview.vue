<script setup>
import { computed, onUnmounted, ref, watch } from 'vue'

const props = defineProps({ api: { type: Object, required: true } })
const emit = defineEmits(['failed'])
const workspace = ref(''), workspaces = ref([]), busy = ref(false), result = ref(null), error = ref('')
const domains = computed(() => result.value?.domains ?? [])
const total = computed(() => domains.value.reduce((sum, domain) => sum + domain.count, 0))
const scopes = computed(() => [
  { label: '账号记忆', items: domains.value.filter(domain => domain.scope === 'account') },
  { label: '工作区记忆', items: domains.value.filter(domain => domain.scope === 'workspace') },
].filter(scope => scope.items.length))
let removed = false, turn = 0
onUnmounted(() => { removed = true })
props.api.list({}).then(page => { if (!removed) workspaces.value = page.workspaces ?? [] }, failure => {
  if (!removed) emit('failed', failure)
})

async function run() {
  const mine = ++turn
  busy.value = true
  result.value = null; error.value = ''
  try {
    const answer = await props.api.preview(workspace.value)
    if (removed || mine !== turn) return
    result.value = answer
  } catch (failure) {
    if (removed || mine !== turn || failure?.name === 'AbortError') return
    if (failure?.status === 503) emit('failed', failure)
    else error.value = '预览失败：' + (failure?.message || failure)
  } finally { if (mine === turn) busy.value = false }
}
watch(workspace, run, { immediate: true })
</script>
<template>
  <section class="jzt-mem-card jzt-mem-injection-preview">
    <h3 class="jzt-mem-card-title">新对话中，AI 能看到什么？</h3>
    <label class="jzt-mem-toolbar">工作区
      <select class="jzt-mem-input" aria-label="预览的工作区" :value="workspace" @change="workspace = $event.target.value">
        <option value="">仅账号记忆</option><option v-for="path in workspaces" :key="path" :value="path">{{ path }}</option>
      </select>
    </label>
    <p v-if="busy" class="jzt-mem-hint" role="status">正在读取记忆…</p>
    <p v-else-if="error" class="jzt-mem-conflict" role="alert">{{ error }} <button type="button" class="jzt-mem-text-button" @click="run">重试</button></p>
    <p v-else-if="result && !result.enabled" class="jzt-mem-hint">{{ result.reason }}</p>
    <p v-else-if="result && !result.text" class="jzt-mem-empty">暂无可用记忆</p>
    <template v-else-if="result">
      <div class="jzt-mem-preview-group">
        <h4 class="jzt-mem-card-head">直接带入的记忆<span class="jzt-mem-badge">{{ result.core.length }} 条</span></h4>
        <p class="jzt-mem-hint">新对话开始时，AI 会直接看到这些内容。</p>
        <ul v-if="result.core.length" class="jzt-mem-list"><li v-for="entry in result.core" :key="entry.id" class="jzt-mem-content">{{ entry.content }}</li></ul>
        <p v-else class="jzt-mem-empty">暂无直接带入的记忆</p>
      </div>
      <div class="jzt-mem-preview-group">
        <h4 class="jzt-mem-card-head">可按需查阅的记忆<span class="jzt-mem-badge">{{ total }} 条</span></h4>
        <p class="jzt-mem-hint">AI 会根据对话内容查阅相关记忆。条数不含已直接带入的记忆。</p>
        <div v-for="scope in scopes" :key="scope.label" class="jzt-mem-preview-scope">
          <strong class="jzt-mem-side-title">{{ scope.label }}</strong>
          <ul class="jzt-mem-list">
            <li v-for="(domain, index) in scope.items" :key="index"><span>{{ domain.name }}</span><span class="jzt-mem-meta">{{ domain.count }} 条</span></li>
          </ul>
        </div>
        <p v-if="!total" class="jzt-mem-empty">暂无可按需查阅的记忆</p>
      </div>
      <details>
        <summary>查看记忆提示词原文</summary>
        <pre class="jzt-mem-preview-text">{{ result.text }}</pre>
      </details>
    </template>
    <p class="jzt-mem-hint">预览不会影响记忆的使用统计。</p>
  </section>
</template>
