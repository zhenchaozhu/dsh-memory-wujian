// ADR-0006: long-term memory reaches the model as one system prompt section: the core preferences,
// how to use memory, and the memory index (store/memory-view.mjs). Nothing is searched or pushed per
// step; the model reads what a task needs with the memory tool (tool/memory-tool.mjs). The section
// only changes with the store, so it is the same for every step of a session.
import { readPolicy, sessionWorkspace } from '../store/policy.mjs'
import { corePreferences, memoryEnabled } from '../store/injection.mjs'
import { memoryIndex, visibleFiles } from '../store/memory-view.mjs'

export { readPolicy, storedPolicy, writePolicy } from '../store/policy.mjs'
export const name = 'dsh-memory-jzt'
export const inject = ['systemPrompt']

const HEADER = '# 长期记忆\n\n以下内容由平台保存，仅在相关任务中参考；用户当前明确的说法优先于这里的内容。\n'

export const GUIDE = `## 记忆索引

下面是平台为用户保存的长期记忆的目录。每行是一个领域文件：领域名、条数、其中的主题和路径，不含具体内容。用 memory 工具的 read 读取路径，能看到该文件全部主题的记忆原文；加上 topic（行里列出的主题名）只读这一个主题。只有读到原文后，才能使用其中的具体约定。

何时使用记忆：
- 只有请求明显自足、不依赖以前的约定时才跳过，例如问当前时间、简单翻译、改写一句话。
- 用户提到索引里的领域、主题、项目或服务，要求“按之前的”“照惯例”，或任务可能依赖以前的项目决定时，先查记忆。
- 拿不准时，做一次快速检索。

快速检索：
1. 从下面的领域和主题中挑出与任务最相关的。能确定要哪个主题时，read 时带上 topic；需要同一领域的多个主题或拿不准时，read 整个文件。
2. 索引里没有合适的领域时，用 search 查关键词，只写关键词，不要粘贴用户的材料。
3. 没有相关结果就停止查记忆，正常完成任务。
记忆可能过时；没有核实时，在回答里说明这些内容来自记忆。`

export function memoryContext(home, workspace) {
  if (!memoryEnabled(home)) return { core: [], shown: [], text: '' }
  const core = corePreferences(home), index = memoryIndex(visibleFiles(home, workspace))
  const parts = [HEADER]
  if (core.length) parts.push(core.map(item => '- ' + item.content).join('\n') + '\n')
  if (index.text) parts.push(GUIDE + '\n\n' + index.text + '\n')
  return { core, shown: index.shown, text: parts.length > 1 ? parts.join('\n') : '' }
}

export const memorySection = (home, workspace) => memoryContext(home, workspace).text

export function apply(ctx, { home }) {
  const enabled = agent => !!agent?.session?.id && readPolicy(home, agent.session.id).enabled
  // The same scope the memory tool uses: the session policy's workspace, else the header's.
  const workspaceOf = session => sessionWorkspace(readPolicy(home, session.id), session)
  ctx.systemPrompt.section({
    name,
    order: ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX'),
    interpolate: false,
    text: ({ agent }) => {
      if (!enabled(agent)) return ''
      try { return memorySection(home, workspaceOf(agent.session)) } catch (error) {
        // A store or file problem leaves memory out of this request; the request goes ahead.
        // Only the code: a store error message can quote the user's own words.
        ctx.logger?.warn?.(`[dsh-memory-jzt] memory section not built: ${error?.code ?? error?.status ?? 'error'}`)
        return ''
      }
    },
  })
}
