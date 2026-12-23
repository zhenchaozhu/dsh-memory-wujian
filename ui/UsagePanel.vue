<script setup>
// 用量: auxiliary request usage (自动记住, 记忆整理) as the plugin reports it, nothing recomputed here.
// Two number cards: today's total against the daily limit (`limit`, the settings' dailyLimit), with a
// bar, both in the warning colour above 80%; and this month's total. Each lists its four parts.
import { computed } from 'vue'
import { USAGE_LABELS } from './format.js'
const props = defineProps({ usage: { type: Object, required: true }, limit: { type: Number, default: null } })
const WARN_AT = 0.8
const used = computed(() => props.usage.today?.total ?? null)
// A limit of 0 allows no auxiliary request at all: the bar shows full.
const ratio = computed(() => used.value === null || props.limit === null ? 0 : props.limit > 0 ? used.value / props.limit : 1)
const width = computed(() => `${Math.min(100, Math.round(ratio.value * 100))}%`)
const warn = computed(() => ratio.value > WARN_AT)
</script>
<template>
  <section class="jzt-mem-card">
    <div class="jzt-mem-card-head"><h3 class="jzt-mem-card-title">用量</h3></div>
    <p class="jzt-mem-hint">自动记住和记忆整理向模型发出的请求所用的 token，不含对话本身。</p>
    <div class="jzt-mem-stats">
      <div class="jzt-mem-stat" :class="{ 'jzt-mem-stat-warn': warn }">
        <span class="jzt-mem-stat-label">今天</span>
        <strong class="jzt-mem-stat-value">{{ used ?? '—' }}</strong>
        <span class="jzt-mem-hint">上限 {{ limit ?? '—' }} token</span>
        <div class="jzt-mem-meter" :class="{ 'jzt-mem-meter-warn': warn }" role="progressbar" aria-label="今天的辅助请求用量"
          aria-valuemin="0" :aria-valuenow="used ?? 0" :aria-valuemax="limit ?? 0"><span class="jzt-mem-meter-fill" :style="{ width }"></span></div>
        <div class="jzt-mem-usage"><span v-for="(name, field) in USAGE_LABELS" :key="field">{{ name }} {{ usage.today?.[field] ?? '—' }}</span></div>
      </div>
      <div class="jzt-mem-stat">
        <span class="jzt-mem-stat-label">本月</span>
        <strong class="jzt-mem-stat-value">{{ usage.month?.total ?? '—' }}</strong>
        <span class="jzt-mem-hint">token</span>
        <div class="jzt-mem-usage"><span v-for="(name, field) in USAGE_LABELS" :key="field">{{ name }} {{ usage.month?.[field] ?? '—' }}</span></div>
      </div>
    </div>
  </section>
</template>
