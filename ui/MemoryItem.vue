<script setup>
// One item of the 记忆 view: its content, with the search's words highlighted (`terms`), one line of
// details below it, and its actions on the right.
import { computed } from 'vue'
import { ORIGIN_LABELS, STATUS_LABELS, durabilityLabel, highlight, scopeLabel, usageLabel } from './format.js'
const props = defineProps({ item: { type: Object, required: true }, core: Boolean, busy: Boolean, terms: { type: Array, default: () => [] } })
const emit = defineEmits(['edit', 'toggle', 'forget', 'open-source'])
const pieces = computed(() => highlight(props.item.content, props.terms))
</script>
<template>
  <li class="jzt-mem-item" :class="{ 'jzt-mem-off': item.status === 'disabled' }">
    <div class="jzt-mem-item-body">
      <p class="jzt-mem-content" :title="item.content"><template v-for="(piece, index) in pieces" :key="index"><mark v-if="piece.hit" class="jzt-mem-mark">{{ piece.text }}</mark><template v-else>{{ piece.text }}</template></template></p>
      <div class="jzt-mem-meta">
        <span class="jzt-mem-scope" :title="scopeLabel(item)">{{ scopeLabel(item) }}</span>
        <span>{{ ORIGIN_LABELS[item.origin] ?? item.origin }}</span>
        <span>{{ durabilityLabel(item) }}</span>
        <span>{{ usageLabel(item) }}</span>
        <span v-if="item.status === 'disabled'" class="jzt-mem-badge jzt-mem-badge-off">{{ STATUS_LABELS[item.status] }}</span>
        <span v-if="core" class="jzt-mem-badge jzt-mem-badge-core">每次带入</span>
        <span v-if="item.pinned" class="jzt-mem-badge">整理时不会改写</span>
      </div>
    </div>
    <div class="jzt-mem-item-actions">
      <button v-if="item.source" type="button" class="jzt-mem-link" @click="emit('open-source', item.source)">来源会话</button>
      <button v-if="!item.expired" type="button" class="jzt-mem-text-button" :disabled="busy" @click="emit('toggle', item)">{{ item.status === 'disabled' ? '启用' : '停用' }}</button>
      <button type="button" class="jzt-mem-text-button" :disabled="busy" @click="emit('edit', item)">编辑</button>
      <button type="button" class="jzt-mem-text-button jzt-mem-danger-text" :disabled="busy" @click="emit('forget', item)">忘记</button>
    </div>
  </li>
</template>
