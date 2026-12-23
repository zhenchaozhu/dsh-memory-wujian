// Interface names and dates for the settings page, in the user's local time.
export const TYPE_LABELS = { user: '身份背景', feedback: '协作偏好', project: '项目', reference: '资料' }
export const ORIGIN_LABELS = { auto: '自动记住', conversation: '对话中记住', manual: '手动添加', import: '导入', consolidated: '整理合并' }
export const STATUS_LABELS = { active: '使用中', disabled: '已停用' }
// Consolidation: why an item was archived, how a run ended, what started it.
export const REASON_LABELS = { exact: '精确重复', expired: '已过期', similarity: '相似合并', llm: '模型压缩', unused: '长期未用', overflow: '超出上限' }
export const RUN_STATUS_LABELS = { running: '进行中', done: '已完成', paused: '已暂停', failed: '失败', skipped: '已跳过' }
export const TRIGGER_LABELS = { manual: '手动', idle: '空闲', threshold: '新增条数', schedule: '每日定时' }
/** The four usage parts as the plugin reports them (store/usage.mjs), in display order. */
export const USAGE_LABELS = { promptTokensNoCache: '未命中缓存的输入', promptTokensCached: '命中缓存的输入', completionTokens: '输出', reasoningTokens: '思考' }
/**
 * What a run does when the status description says consolidation cannot ask the model (ticket 08):
 * only steps 1 and 2. `reason` is the plugin's ('没有可用的模型路由' or '已达每日上限').
 */
export function modelHint(access) {
  if (!access || access.canUseModel) return ''
  const steps = '整理只做精确去重和过期归档，'
  if (access.reason === '已达每日上限') return `今天的辅助请求已达每日上限：${steps}相似合并与归入领域等到明天，或在下方“高级”里调高每日用量上限。`
  return `辅助模型不可用${access.reason ? `（${access.reason}）` : ''}：${steps}相似合并与归入领域需要在下方“模型”里选择辅助模型。`
}
export const archivedCounts = counts => Object.entries(REASON_LABELS).map(([key, label]) => `${label} ${counts?.[key] ?? '—'}`).join(' · ')
/** A run's directory rebuild (定期重排): what changed, '' without one. */
export const rebuildText = rebuild => rebuild
  ? `重排领域与主题：领域 新增 ${rebuild.domains.added} · 合并 ${rebuild.domains.merged} · 改名 ${rebuild.domains.renamed}；主题 合并 ${rebuild.topics.merged} · 改名 ${rebuild.topics.renamed}` : ''
/** A run's archive counts by reason, the archived items it deleted past their retention, then its rebuild if any. */
export const runCounts = run => [`${archivedCounts(run?.archived)} · 到期删除 ${run?.purged ?? '—'}`, rebuildText(run?.rebuild)].filter(Boolean).join('；')

const DAY = 864e5
/** Archived items are kept this long (the plugin's ARCHIVE_RETENTION_DAYS); one with fewer days left shows them. */
export const ARCHIVE_RETENTION_DAYS = 30
export const REMAINING_SHOWN_DAYS = 7
/** '剩余 N 天' (whole days, rounded up) when the deletion is at most REMAINING_SHOWN_DAYS away, else ''. */
export function remainingLabel(deleteAt, now = Date.now()) {
  const left = Date.parse(deleteAt) - now
  if (!(left <= REMAINING_SHOWN_DAYS * DAY)) return ''
  return left > 0 ? `剩余 ${Math.ceil(left / DAY)} 天` : '即将删除'
}

const pad = value => String(value).padStart(2, '0')
export function localDate(iso) {
  const date = new Date(iso)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}
export const localTime = iso => { const date = new Date(iso); return `${localDate(iso)} ${pad(date.getHours())}:${pad(date.getMinutes())}` }
/** The end of a local day, as the plugin stores an expiry. */
export const endOfDay = day => new Date(`${day}T23:59:59`).toISOString()

/** The words of a search, each highlighted on its own. */
export const searchTerms = query => [...new Set(query.trim().split(/\s+/).filter(Boolean))]
/** `text` cut into pieces, `hit` where one of `terms` appears (any case). */
export function highlight(text, terms) {
  if (!terms.length) return [{ text, hit: false }]
  const escaped = [...terms].sort((a, b) => b.length - a.length).map(term => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  return text.split(new RegExp(`(${escaped.join('|')})`, 'gi')).filter(Boolean)
    .map(piece => ({ text: piece, hit: terms.some(term => term.toLowerCase() === piece.toLowerCase()) }))
}

export const scopeLabel = item => item.workspace ?? '账号级'
export const durabilityLabel = item => item.durability === 'temporary' && item.expiresAt ? `临时 · ${localDate(item.expiresAt)} 到期` : item.durability === 'temporary' ? '临时' : '长期'
export const usageLabel = item => item.lastUsedAt ? `最近使用 ${localTime(item.lastUsedAt)} · 共 ${item.useCount} 次` : '尚未使用'

/** The 记忆列表 card's warning while more active items than the cap are kept (`itemCap`, `capReached`; ADR-0008); '' within it. */
export const capWarning = page => page?.capReached ? `启用中的记忆超过 ${page.itemCap} 条，下一次整理会把最少使用的那些归档（可在“已归档”里恢复）。` : ''
