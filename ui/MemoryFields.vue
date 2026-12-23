<script setup>
// An item's scope and lifetime, with the workspace path and the expiry day when they apply.
// `draft` (memory-draft.js) is the caller's reactive draft; the fields write into it.
const props = defineProps({ draft: { type: Object, required: true } })
const value = event => event.target.value
const set = (key, event) => { props.draft[key] = value(event) }
</script>
<template>
  <div class="jzt-mem-row">
    <label class="jzt-mem-field">适用范围
      <select class="jzt-mem-input" aria-label="适用范围" :value="draft.scope" @change="set('scope', $event)">
        <option value="all">全部项目</option><option value="workspace">某个工作区</option>
      </select>
    </label>
    <label class="jzt-mem-field">有效期
      <select class="jzt-mem-input" aria-label="有效期" :value="draft.durability" @change="set('durability', $event)">
        <option value="permanent">长期</option><option value="temporary">临时</option>
      </select>
    </label>
  </div>
  <label v-if="draft.scope === 'workspace'" class="jzt-mem-field">工作区路径
    <input class="jzt-mem-input" aria-label="工作区路径" required placeholder="例如：/Users/me/projects/app" :value="draft.workspace" @input="set('workspace', $event)"/>
  </label>
  <label v-if="draft.durability === 'temporary'" class="jzt-mem-field">到期日（必填）
    <input class="jzt-mem-input" type="date" aria-label="到期日" required :value="draft.day" @input="set('day', $event)"/>
  </label>
</template>
