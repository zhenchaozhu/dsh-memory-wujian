<script setup>
// Asking before forgetting one item: the content is deleted and joins the "不要记住" list.
defineProps({ busy: Boolean })
const emit = defineEmits(['cancel', 'confirm'])
</script>
<template>
  <section class="jzt-mem-dialog jzt-mem-dialog-small" role="alertdialog" aria-modal="true" aria-label="忘记这条记忆">
    <h3 class="jzt-mem-dialog-title">忘记这条记忆？</h3>
    <p>原文会被删除，相同内容以后不会再自动记住；你仍可以在对话中明确要求助手记住。不会删除原始会话或工作文件。</p>
    <div class="jzt-mem-buttons">
      <button type="button" class="jzt-mem-secondary" @click="emit('cancel')">取消</button>
      <button type="button" class="jzt-mem-danger-button" :disabled="busy" @click="emit('confirm')">确认忘记</button>
    </div>
  </section>
</template>
