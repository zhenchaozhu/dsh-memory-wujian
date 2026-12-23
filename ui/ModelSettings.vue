<script setup>
// 模型: the model the auxiliary requests use.
// The card reads the models the auxiliary requests can use (settings?models=1) when it appears; a failed
// read or an empty list leaves the provider and model text fields.
import { onMounted, onUnmounted, ref } from 'vue'
import ModelPicker from './ModelPicker.vue'
import { useConfigForm } from './config-form.js'

const props = defineProps({ settings: { type: Object, required: true }, api: { type: Object, required: true }, writes: { type: Object, required: true } })
const emit = defineEmits(['notify', 'failed', 'saved'])
const { draft, error, busy, field, dirty, save } = useConfigForm(props, emit)
const models = ref(undefined)
let removed = false
onUnmounted(() => { removed = true })

async function readModels() {
  try {
    const answer = await props.api.settings({ models: true })
    if (!removed) models.value = Array.isArray(answer?.models) && answer.models.length ? answer.models : null
  } catch (problem) {
    if (removed || problem?.name === 'AbortError') return
    if (problem?.status === 503) emit('failed', problem)
    else models.value = null
  }
}
onMounted(readModels)
const value = event => event.target.value
</script>
<template>
  <section class="jzt-mem-card">
    <div class="jzt-mem-card-head"><h3 class="jzt-mem-card-title">模型</h3></div>
    <div class="jzt-mem-row">
      <label v-if="models !== null" class="jzt-mem-field jzt-mem-field-wide">辅助请求使用的模型
        <ModelPicker :models="models" :provider="field('provider')" :model="field('model')" @pick="route => { draft.provider = route.provider; draft.model = route.model }"/>
        <span class="jzt-mem-field-hint">自动记住和记忆整理使用；留空则跟随当前会话的模型</span>
      </label>
      <template v-else>
        <label class="jzt-mem-field">辅助模型提供方
          <input class="jzt-mem-input" aria-label="辅助模型提供方" placeholder="留空则跟随当前会话的模型" :value="field('provider')" @input="draft.provider = value($event)"/>
        </label>
        <label class="jzt-mem-field">辅助模型名称
          <input class="jzt-mem-input" aria-label="辅助模型名称" placeholder="与提供方同时填写" :value="field('model')" @input="draft.model = value($event)"/>
        </label>
      </template>
    </div>
    <p v-if="error" class="jzt-mem-conflict" role="alert">{{ error }}</p>
    <div class="jzt-mem-buttons">
      <button type="button" class="jzt-mem-primary" :disabled="!dirty || busy" @click="save">保存配置</button>
    </div>
  </section>
</template>
