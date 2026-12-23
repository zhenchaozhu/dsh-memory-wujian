<script setup>
// The "记忆" view: active and disabled items for the search (`query`, from the 搜索记忆 card) and the
// filters, the editor, forgetting from the list, import and export. New items come from the
// 添加记忆 card; `revision` changing after one was added reads the list again. It shows only what the plugin
// confirmed: every write names one item and its version, and is tracked in `writes` until the plugin
// answers. `revision` changing (a consolidation run ended) reads the list again.
import { computed, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import MemoryItem from './MemoryItem.vue'
import MemoryEditor from './MemoryEditor.vue'
import ForgetConfirm from './ForgetConfirm.vue'
import { STATUS_LABELS, capWarning, searchTerms } from './format.js'

const props = defineProps({
  api: { type: Object, required: true },
  writes: { type: Object, required: true },
  focusId: { type: String, default: '' },
  saveFile: { type: Function, default: null },
  query: { type: String, default: '' },
  revision: { type: Number, default: 0 },
})
// `failed`: an error the page shows (503: the plugin is unavailable); `focused`: focusId was handled;
// `listed`: a list arrived, `{ count, filtered, changed, capWarning }` (filtered: by the search or a filter;
// changed: a write or a consolidation run came before it; capWarning: 条目上限's, '' at or below it, for the whole account).
const emit = defineEmits(['notify', 'failed', 'focused', 'open-source', 'listed'])
const IMPORT_BYTES = 8 * 1024 * 1024
const CONFLICT = '这条记忆已在别处修改，已刷新为最新内容。'
const GONE = '这条记忆已被忘记'

const loaded = ref(false), loadError = ref(''), items = ref([]), coreIds = ref([]), workspaces = ref([]), busy = reactive(new Set())
const filters = reactive({ scope: '', status: '' })
const editing = ref(null), forgetting = ref(null), importInput = ref(null)
const terms = computed(() => searchTerms(props.query))
const filtered = () => !!(props.query || filters.scope || filters.status)
// `changed` starts true: the first list may follow writes made while this view was not shown.
let removed = false, listed = 0, changed = true

function download(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }))
  const link = Object.assign(document.createElement('a'), { href: url, download: name })
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
const notify = message => { if (!removed) emit('notify', message) }
const failed = error => { if (!removed) emit('failed', error) }
async function load() {
  const turn = ++listed
  const page = await props.api.list({ q: props.query, ...filters })
  if (turn !== listed || removed) return
  items.value = page.items; coreIds.value = page.coreIds; workspaces.value = page.workspaces ?? []; loaded.value = true
  emit('listed', { count: page.items.length, filtered: filtered(), changed, capWarning: capWarning(page) })
  changed = false
}
// Every write is tracked until the plugin answers; the next list reports that the items may have changed.
const track = promise => { changed = true; return props.writes.track(promise) }
const latest = async id => (await props.api.list({})).items.find(entry => entry.id === id)
// Before the first list arrives a failure (other than 503, the page's) shows in place of the list
// with a retry; after it, a failed refresh keeps the list shown and only tells the user.
function listFailed(error) {
  if (removed || error?.name === 'AbortError') return
  if (!loaded.value && error?.status !== 503) loadError.value = '无法读取长期记忆：' + (error?.message || error)
  else failed(error)
}
const refresh = () => load().then(() => { loadError.value = '' }, listFailed)

async function focus(id) {
  try {
    await load()
    loadError.value = ''
    const found = items.value.find(entry => entry.id === id) ?? await latest(id)
    if (removed) return
    if (found) editing.value = { item: found, key: found.id + ':' + Date.now() }
    else notify(GONE)
  } catch (error) { listFailed(error) }
  emit('focused')
}
onMounted(() => { if (props.focusId) focus(props.focusId); else refresh() })
watch(() => props.focusId, id => { if (id) focus(id) })
watch(() => props.query, () => refresh())
watch(() => props.revision, () => { changed = true; refresh() })
onUnmounted(() => { removed = true })

function filter(key, value) { filters[key] = value; refresh() }

async function toggle(item) {
  busy.add(item.id)
  try {
    await track(props.api.update(item.id, item.version, { status: item.status === 'disabled' ? 'active' : 'disabled' }))
  } catch (error) {
    if (error?.status === 409) notify(CONFLICT)
    else if (error?.status === 404) notify(GONE)
    else failed(error)
  } finally { busy.delete(item.id) }
  await refresh()
}
// A stale version leaves the editor open on the latest item; a vanished one closes it.
async function conflicted(error) {
  if (error?.status !== 409 && error?.status !== 404) return failed(error)
  const current = await latest(editing.value.item.id).catch(() => undefined)
  await refresh()
  if (removed || !editing.value) return
  if (!current) { editing.value = null; notify(GONE); return }
  editing.value = { ...editing.value, item: current, latest: current, conflict: CONFLICT + '再次保存会用你的内容替换它。' }
  notify(CONFLICT)
}
async function save(change) {
  const target = editing.value
  target.busy = true
  try {
    await track(props.api.update(target.item.id, target.item.version, change))
    if (editing.value === target) editing.value = null
    notify('记忆已保存')
    await refresh()
  } catch (error) { await conflicted(error) } finally { target.busy = false }
}
async function forget() {
  const target = editing.value
  try {
    await track(props.api.forget(target.item.id, target.item.version))
    if (editing.value === target) editing.value = null
    notify('已忘记这条记忆')
    await refresh()
  } catch (error) { await conflicted(error) }
}
// Forgetting from the list, once confirmed: the item stays shown (its actions disabled) until the plugin answers.
async function forgetRow() {
  const item = forgetting.value
  forgetting.value = null
  busy.add(item.id)
  try {
    await track(props.api.forget(item.id, item.version))
    notify('已忘记这条记忆')
  } catch (error) {
    if (error?.status === 409) notify(CONFLICT)
    else if (error?.status === 404) notify(GONE)
    else failed(error)
  } finally { busy.delete(item.id) }
  await refresh()
}
function closeConfirm(event) { if (event.key === 'Escape') { event.preventDefault(); forgetting.value = null } }

async function importFile(event) {
  const file = event.target.files?.[0]
  event.target.value = ''
  if (!file) return
  if (file.size > IMPORT_BYTES) return notify('导入失败：文件不能超过 8 MB')
  let parsed
  try { parsed = JSON.parse(await file.text()) } catch { return notify('导入失败：文件不是合法的 JSON') }
  try {
    const result = await track(props.api.importFile(parsed))
    notify(`已导入 ${result.imported} 条记忆${result.skipped ? `，跳过 ${result.skipped} 条` : ''}。启用中的记忆超过 256 条时，超出的部分会在下次整理时归档。`)
    await refresh()
  } catch (error) { if (error?.status === 503) failed(error); else notify('导入失败：' + (error?.message || error)) }
}
async function exportFile() {
  try { (props.saveFile ?? download)('小智的长期记忆.json', JSON.stringify(await props.api.exportFile(), null, 2)) } catch (error) { failed(error) }
}
const value = event => event.target.value
</script>
<template>
  <div class="jzt-mem-toolbar">
    <select class="jzt-mem-input" aria-label="范围筛选" :value="filters.scope" @change="filter('scope', value($event))">
      <option value="">全部范围</option><option value="account">账号级</option><option v-for="path in workspaces" :key="path" :value="path">{{ path }}</option>
    </select>
    <select class="jzt-mem-input" aria-label="状态筛选" :value="filters.status" @change="filter('status', value($event))">
      <option value="">全部状态</option><option v-for="(label, key) in STATUS_LABELS" :key="key" :value="key">{{ label }}</option>
    </select>
    <span class="jzt-mem-spacer"></span>
    <button type="button" class="jzt-mem-text-button" @click="importInput?.click()">导入</button>
    <input ref="importInput" class="jzt-mem-hidden" type="file" accept=".json,application/json" aria-label="导入文件" @change="importFile"/>
    <button type="button" class="jzt-mem-text-button" @click="exportFile">导出</button>
  </div>
  <div v-if="!loaded && loadError" class="jzt-mem-setting">
    <p class="jzt-mem-unavailable" role="alert">{{ loadError }}</p>
    <button type="button" class="jzt-mem-text-button" @click="refresh">重试</button>
  </div>
  <p v-else-if="!loaded" class="jzt-mem-hint">正在读取长期记忆…</p>
  <ul v-else-if="items.length" class="jzt-mem-list">
    <MemoryItem v-for="entry in items" :key="entry.id" :item="entry" :core="coreIds.includes(entry.id)" :busy="busy.has(entry.id)" :terms="terms"
      @edit="editing = { item: entry, key: entry.id + ':' + Date.now() }" @toggle="toggle" @forget="entry => { forgetting = entry }" @open-source="id => emit('open-source', id)"/>
  </ul>
  <p v-else class="jzt-mem-empty">{{ filtered() ? '没有符合条件的记忆' : '还没有长期记忆，可以在下方添加，或在对话中告诉小智“记住……”' }}</p>
  <MemoryEditor v-if="editing" :key="editing.key" :item="editing.item" :latest="editing.latest" :conflict="editing.conflict" :busy="!!editing.busy"
    @save="save" @cancel="editing = null" @forget="forget"/>
  <div v-if="forgetting" class="jzt-mem-overlay" @keydown="closeConfirm">
    <ForgetConfirm @cancel="forgetting = null" @confirm="forgetRow"/>
  </div>
</template>
