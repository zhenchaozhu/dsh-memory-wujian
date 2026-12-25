<script setup>
// 添加记忆: a text box and the button; once the box has focus, scope and lifetime too,
// with a line saying when the item will be a core
// preference. Adding goes through the plugin's write, tracked in `writes`; `created` tells the tab
// to read the list again, so the new item shows once the plugin confirmed it. A refused add keeps
// the input and the page shows the plugin's message (`failed`).
import { computed, reactive, ref } from 'vue'
import MemoryFields from './MemoryFields.vue'
import { becomesCore, draftChange, draftOf, draftValid } from './memory-draft.js'

const props = defineProps({ api: { type: Object, required: true }, writes: { type: Object, required: true } })
const emit = defineEmits(['notify', 'failed', 'created'])
const draft = reactive(draftOf()), open = ref(false), busy = ref(false)
const valid = computed(() => draftValid(draft))
const core = computed(() => becomesCore(draft))

async function add() {
  if (!valid.value || busy.value) return
  busy.value = true
  try {
    await props.writes.track(props.api.create(draftChange(draft)))
    Object.assign(draft, draftOf())
    open.value = false
    emit('notify', '记忆已保存')
    emit('created')
  } catch (error) { emit('failed', error) } finally { busy.value = false }
}
const value = event => event.target.value
</script>
<template>
  <section class="jzt-mem-card">
    <div class="jzt-mem-card-head"><h3 class="jzt-mem-card-title">添加记忆</h3></div>
    <textarea class="jzt-mem-input" :rows="open ? 3 : 2" maxlength="500" aria-label="要记住的内容" placeholder="写下希望助手长期记住的内容，例如：回复先给结论再展开"
      :value="draft.content" @input="draft.content = value($event)" @focus="open = true"></textarea>
    <template v-if="open">
      <MemoryFields :draft="draft"/>
      <p v-if="core" class="jzt-mem-hint jzt-mem-core-hint">将成为核心偏好，每次对话都会带入</p>
    </template>
    <div class="jzt-mem-buttons">
      <button type="button" class="jzt-mem-primary" :disabled="!valid || busy" @click="add">添加记忆</button>
    </div>
  </section>
</template>
