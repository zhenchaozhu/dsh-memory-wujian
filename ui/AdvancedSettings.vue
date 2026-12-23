<script setup>
// 高级: the rest of the local configuration (daily limit, idle time, consolidation window) in a fold,
// closed by default. The platform cannot push these yet, so they stay editable here. While the form
// holds unsaved input or a refused save's message, the fold stays open, so neither is lost by closing it.
// The window appears once the plugin reports it (ticket 09).
import { ref } from 'vue'
import { useConfigForm } from './config-form.js'

const props = defineProps({ settings: { type: Object, required: true }, api: { type: Object, required: true }, writes: { type: Object, required: true } })
const emit = defineEmits(['notify', 'failed', 'saved'])
const { draft, error, busy, field, dirty, held, save } = useConfigForm(props, emit)
const open = ref(false)
function toggle() { if (!(open.value && held.value)) open.value = !open.value }
const value = event => event.target.value
</script>
<template>
  <section class="jzt-mem-card">
    <div class="jzt-mem-fold-row">
      <h3 class="jzt-mem-card-title"><button type="button" class="jzt-mem-fold" :aria-expanded="String(open)" @click="toggle">高级<span class="jzt-mem-chevron" aria-hidden="true"></span></button></h3>
      <span v-if="!open" class="jzt-mem-hint jzt-mem-summary">更多配置</span>
      <span v-else-if="held" class="jzt-mem-hint">有未保存的修改，保存后才能收起</span>
    </div>
    <template v-if="open">
      <p class="jzt-mem-hint">本机记忆配置，只对本机这个账号生效。</p>
      <div class="jzt-mem-row">
        <label class="jzt-mem-field">每日用量上限（token）
          <input class="jzt-mem-input" type="number" min="0" aria-label="每日用量上限" :value="field('dailyLimit')" @input="draft.dailyLimit = value($event)"/>
        </label>
        <label class="jzt-mem-field">空闲多久后自动记住（秒）
          <input class="jzt-mem-input" type="number" min="1" aria-label="空闲时间（秒）" :value="field('idle')" @input="draft.idle = value($event)"/>
        </label>
      </div>
      <template v-if="settings.consolidationWindow">
        <div class="jzt-mem-row">
          <label class="jzt-mem-field">整理时段开始
            <input class="jzt-mem-input" type="time" aria-label="整理开始时间" :value="field('start')" @input="draft.start = value($event)"/>
          </label>
          <label class="jzt-mem-field">整理时段结束
            <input class="jzt-mem-input" type="time" aria-label="整理结束时间" :value="field('end')" @input="draft.end = value($event)"/>
          </label>
        </div>
        <div class="jzt-mem-setting">
          <p class="jzt-mem-hint">周末全天都可以整理（自动整理只在整理时段内调用模型，立即整理不受限制）</p>
          <button type="button" role="switch" aria-label="周末全天整理" class="jzt-mem-switch" :class="{ 'jzt-mem-on': field('weekends') }"
            :aria-checked="String(field('weekends'))" @click="draft.weekends = !field('weekends')"><span class="jzt-mem-knob"></span></button>
        </div>
      </template>
      <p v-if="error" class="jzt-mem-conflict" role="alert">{{ error }}</p>
      <div class="jzt-mem-buttons">
        <button type="button" class="jzt-mem-primary" :disabled="!dirty || busy" @click="save">保存配置</button>
      </div>
    </template>
  </section>
</template>
