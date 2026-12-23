<script setup>
// The 设置 tab, top to bottom: 基本 (the switch and the mode), 记忆整理, 模型, 用量 and 高级.
// Every saved change comes back from the plugin as the page's settings (`saved`).
import ConsolidationPanel from './ConsolidationPanel.vue'
import ModelSettings from './ModelSettings.vue'
import UsagePanel from './UsagePanel.vue'
import AdvancedSettings from './AdvancedSettings.vue'

const props = defineProps({ settings: { type: Object, required: true }, api: { type: Object, required: true }, writes: { type: Object, required: true },
  pollMs: { type: Number, default: 2000 } })
// `finished`: a consolidation run ended (the usage and the archived items have moved).
const emit = defineEmits(['notify', 'failed', 'saved', 'finished'])
async function change(fields) {
  try { emit('saved', await props.writes.track(props.api.saveSettings(fields))) } catch (error) { emit('failed', error) }
}
const value = event => event.target.value
const relay = { onNotify: message => emit('notify', message), onFailed: error => emit('failed', error), onSaved: next => emit('saved', next) }
</script>
<template>
  <section class="jzt-mem-card">
    <div class="jzt-mem-card-head"><h3 class="jzt-mem-card-title">基本</h3></div>
    <div class="jzt-mem-setting">
      <div><p>使用长期记忆</p><p class="jzt-mem-hint">关闭后暂停读取和新增，已有记忆仍会保留。</p></div>
      <button type="button" role="switch" aria-label="使用长期记忆" class="jzt-mem-switch" :class="{ 'jzt-mem-on': settings.enabled }"
        :aria-checked="String(settings.enabled)" @click="change({ enabled: !settings.enabled })"><span class="jzt-mem-knob"></span></button>
    </div>
    <div class="jzt-mem-setting">
      <div><p>记忆方式</p><p class="jzt-mem-hint">自动记住会在对话空闲时整理值得长期记住的内容。</p></div>
      <select class="jzt-mem-input" aria-label="记忆方式" :value="settings.mode" :disabled="!settings.enabled" @change="change({ mode: value($event) })">
        <option value="auto">自动记住</option><option value="explicit">仅在我要求时记住</option>
      </select>
    </div>
  </section>
  <ConsolidationPanel :api="api" :writes="writes" :poll-ms="pollMs" :settings="settings" @notify="relay.onNotify" @failed="relay.onFailed" @saved="relay.onSaved" @finished="emit('finished')"/>
  <ModelSettings :settings="settings" :api="api" :writes="writes" v-bind="relay"/>
  <UsagePanel v-if="settings.usage" :usage="settings.usage" :limit="settings.dailyLimit ?? null"/>
  <AdvancedSettings :settings="settings" :api="api" :writes="writes" v-bind="relay"/>
</template>
