<script setup>
// One item's editor. The draft survives a conflict: the page swaps in the latest item as
// the base and the user decides whether saving again should replace it. New items are added in
// the 添加记忆 card (MemoryComposer.vue), which shares the fields and the draft.
import { computed, onMounted, reactive, ref } from 'vue'
import ForgetConfirm from './ForgetConfirm.vue'
import MemoryFields from './MemoryFields.vue'
import { draftChange, draftOf, draftValid } from './memory-draft.js'
const props = defineProps({ item: { type: Object, required: true }, latest: Object, conflict: String, busy: Boolean })
const emit = defineEmits(['save', 'cancel', 'forget'])
const start = props.item
const draft = reactive(draftOf(start))
const confirming = ref(false), content = ref(null)
onMounted(() => content.value?.focus?.())
const valid = computed(() => draftValid(draft))
const value = event => event.target.value
function save() { if (valid.value && !props.busy) emit('save', draftChange(draft, start)) }
function keydown(event) {
  if (event.key !== 'Escape') return
  event.preventDefault()
  if (confirming.value) confirming.value = false
  else emit('cancel')
}
</script>
<template>
  <div class="jzt-mem-overlay" @keydown="keydown">
    <section v-if="!confirming" class="jzt-mem-dialog" role="dialog" aria-modal="true" aria-label="编辑记忆">
      <h3 class="jzt-mem-dialog-title">编辑记忆</h3>
      <p v-if="conflict" class="jzt-mem-conflict" role="alert">{{ conflict }}<span v-if="latest"> 最新内容：{{ latest.content }}</span></p>
      <label class="jzt-mem-field">记忆内容
        <textarea ref="content" class="jzt-mem-input" rows="5" maxlength="500" aria-label="记忆内容" :value="draft.content" @input="draft.content = value($event)"></textarea>
      </label>
      <MemoryFields :draft="draft"/>
      <p v-if="item.legacyLabel" class="jzt-mem-hint">首版项目标签：{{ item.legacyLabel }}（只读）</p>
      <div class="jzt-mem-buttons">
        <button type="button" class="jzt-mem-text-button jzt-mem-danger" :disabled="busy" @click="confirming = true">忘记这条记忆</button>
        <button type="button" class="jzt-mem-secondary" @click="emit('cancel')">取消</button>
        <button type="button" class="jzt-mem-primary" :disabled="!valid || busy" @click="save">保存</button>
      </div>
    </section>
    <ForgetConfirm v-else :busy="busy" @cancel="confirming = false" @confirm="emit('forget')"/>
  </div>
</template>
