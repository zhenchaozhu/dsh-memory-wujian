// The consolidation request's text and the check of its answer (Q-10). The fixed instructions and
// output format are the system prompt, the same for both steps and every request, so a provider can
// cache them; the user message holds the step, the time and one group of candidates, never any
// conversation. An answer that breaks the format in any part is refused whole.
import { redactCredentialLiterals } from '../store/credentials.mjs'
import { sentAt } from '../extraction/prompt.mjs'

export const CONTENT_LIMIT = 500
const TYPES = ['user', 'feedback', 'project', 'reference']
export const STEPS = Object.freeze({
  similar: { label: '相似合并', task: '下列候选内容相近，判断其中哪些说的是同一件事实', minFrom: 2, expire: false },
})

export const SYSTEM = `你负责在后台整理用户的长期记忆。每次只处理一组候选条目：判断哪些候选说的是同一件事实。是同一事实的合并成一条（from 至少列出 2 个候选 id）；不是同一事实的不要列出。
合并后的 content 不超过 ${CONTENT_LIMIT} 字，写成可以单独看懂的话；涉及时间的一律写绝对日期。临时事项用 durability: "temporary"，并给出带时区的 ISO 8601 绝对时间 expiresAt。
只能使用本次候选里的 id，每个 id 最多出现一次；没有出现在任何 from 里的候选保持不变。
只输出一个 JSON 对象，不要输出其他文字：
{ "merges": [
    { "from": ["<候选 id>", ...],
      "content": "合并后的内容",
      "durability": "permanent | temporary",
      "expiresAt": "临时条目的绝对时间，temporary 时必填" } ],
  "expire": [] }
expire 保持为空。不需要改动时输出 {"merges": []}。`

const bytes = text => Buffer.byteLength(text, 'utf8')

function line(row, timeZone) {
  const scope = row.workspace ? '项目内' : '账号级'
  let text = `[${row.id}] ${scope} · ${redactCredentialLiterals(row.content)}`
  if (row.durability === 'temporary') {
    text += row.expires_at ? ` · 临时，到期 ${sentAt(row.expires_at, timeZone)}`
      : ` · 临时，无到期时间，最近使用 ${sentAt(row.last_used_at ?? row.created_at, timeZone)}`
  }
  return text
}

/**
 * The request's user message for `step` and the candidates it lists: as many of `rows` (in order)
 * as fit `budget` bytes. The answer may only name those.
 * @returns {{ input: string, taken: object[] }}
 */
export function requestInput(step, rows, { now, timeZone, budget, references = [] }) {
  const head = `任务：${STEPS[step].label}（${STEPS[step].task}）\n当前时间：${sentAt(now, timeZone)}\n## 候选`
  const taken = [], lines = []
  let used = bytes(head)
  for (const row of rows) {
    const entry = line(row, timeZone)
    if (used + bytes(entry) + 1 > budget) break
    taken.push(row); lines.push(entry); used += bytes(entry) + 1
  }
  const hints = references.map(reference => `- ${reference.kind}：${redactCredentialLiterals(reference.value)}（${redactCredentialLiterals(reference.why)}）`)
  const evidence = []
  for (const entry of ['## 参考线索（仅作证据）', ...hints]) {
    if (used + bytes(entry) + 1 > budget) break
    evidence.push(entry)
    used += bytes(entry) + 1
  }
  return { input: [head, ...lines, ...evidence].join('\n'), taken }
}

const fenced = text => text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
const invalid = (code, message) => Object.assign(new Error(message), { code })

/**
 * The answer's merges and expired ids, checked against the candidates `rows` of `step`.
 * @throws {Error} code INVALID_JSON or INVALID_SHAPE: nothing of the answer is used
 * @returns {{ merges: { from: string[], content: string, type: string, durability: string, expiresAt: string | null }[], expire: string[] }}
 */
export function parseAnswer(text, step, rows) {
  let value
  try { value = JSON.parse(fenced(text)) } catch { throw invalid('INVALID_JSON', '整理结果不是 JSON') }
  const shape = message => invalid('INVALID_SHAPE', message)
  if (!value || typeof value !== 'object' || !Array.isArray(value.merges)) throw shape('整理结果缺少 merges 数组')
  const byId = new Map(rows.map(row => [row.id, row])), seen = new Set()
  const claim = id => {
    if (typeof id !== 'string' || !byId.has(id)) throw shape('整理结果引用了候选以外的条目')
    if (seen.has(id)) throw shape('整理结果中同一条目出现了不止一次')
    seen.add(id)
  }
  const merges = value.merges.map(merge => {
    if (!merge || typeof merge !== 'object' || !Array.isArray(merge.from) || merge.from.length < STEPS[step].minFrom) throw shape('合并来源条数不足')
    merge.from.forEach(claim)
    const content = typeof merge.content === 'string' ? redactCredentialLiterals(merge.content) : ''
    if (!content || [...content].length > CONTENT_LIMIT) throw shape(`合并内容必须是 1 到 ${CONTENT_LIMIT} 字`)
    if (merge.type !== undefined && !TYPES.includes(merge.type)) throw shape('合并结果的 type 无效')
    const durability = merge.durability ?? 'permanent'
    if (!['permanent', 'temporary'].includes(durability)) throw shape('合并结果的 durability 无效')
    const expires = durability === 'temporary' ? Date.parse(merge.expiresAt) : NaN
    if (durability === 'temporary' && !Number.isFinite(expires)) throw shape('临时条目缺少有效的 expiresAt')
    return { from: merge.from, content, ...(merge.type ? { type: merge.type } : {}), durability,
      expiresAt: durability === 'temporary' ? new Date(expires).toISOString() : null }
  })
  const expire = value.expire ?? []
  if (!Array.isArray(expire) || (expire.length && !STEPS[step].expire)) throw shape('expire 必须为空')
  for (const id of expire) {
    claim(id)
    if (byId.get(id).durability !== 'temporary') throw shape('expire 只能包含临时条目')
  }
  return { merges, expire }
}
