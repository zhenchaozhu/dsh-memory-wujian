<script setup>
// 辅助请求使用的模型: one of the models the plugin listed (GET settings?models=1), grouped by provider.
// The first choice follows the session's model (provider and model both empty). A saved route the
// list no longer has stays shown and selected as "provider / model（当前不可用）", never silently
// replaced. `models` undefined: still reading; the choice waits, showing the saved route.
import { computed } from 'vue'

const props = defineProps({ models: { type: Array, default: undefined }, provider: { type: String, default: '' }, model: { type: String, default: '' } })
const emit = defineEmits(['pick'])
const key = (provider, model) => JSON.stringify([provider, model])
const current = computed(() => props.provider || props.model ? key(props.provider, props.model) : '')
const listed = computed(() => (props.models ?? []).some(group => group.provider === props.provider && group.models.some(entry => entry.id === props.model)))
function pick(event) {
  const value = event.target.value
  const [provider, model] = value ? JSON.parse(value) : ['', '']
  emit('pick', { provider, model })
}
</script>
<template>
  <select class="jzt-mem-input" aria-label="辅助请求使用的模型" :value="current" :disabled="models === undefined" @change="pick">
    <option value="">跟随会话模型</option>
    <option v-if="current && !listed" :value="current">{{ provider }} / {{ model }}{{ models === undefined ? '' : '（当前不可用）' }}</option>
    <optgroup v-for="group in models ?? []" :key="group.provider" :label="group.name">
      <option v-for="entry in group.models" :key="entry.id" :value="key(group.provider, entry.id)">{{ entry.name }}</option>
    </optgroup>
  </select>
</template>
