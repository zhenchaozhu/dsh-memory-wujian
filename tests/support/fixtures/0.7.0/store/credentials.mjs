// Recognizable literals only. Never resolve a reference or inspect the environment.
const pem = /(?:\b(?:export\s+)?[\w-]{0,128}PRIVATE[_ -]?KEY["']?\s*[:=]\s*["']?)?-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?)-----[\s\S]*?(?:-----END \1-----|$)/gi
const token = /\b(?:sk-[\w-]{12,}|[sr]k_(?:live|test)_[\w]{12,}|glpat-[\w-]{16,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|AIza[\w-]{35}|AKIA[A-Z0-9]{16}|xox[baprs]-[\w-]{12,})/g
const variable = String.raw`[A-Za-z_]\w*`
const lookup = String.raw`(?:\$\{(?:[Ee][Nn][Vv]:)?${variable}\}|\$(?:[Ee][Nn][Vv]:)?${variable}|%${variable}%|(?:process\.env|import\.meta\.env)\.${variable}|(?:process\.env|os\.environ)\[['"]${variable}['"]\]|os\.getenv\(['"]${variable}['"]\))`
const reference = new RegExp(`^${lookup}$`)
const field = String.raw`(?:\b(?:[\w-]{1,128}[_-])?(?:api[ _-]?key|password|passwd|pwd)\b|密码|口令)`
// Legal JSON whitespace around ':' is any run of space, tab, CR or newline, not just space/tab
// (RFC 8259 §2): a field formatted (or pretty-printed) across lines must be caught the same way.
const separator = String.raw`\s*(?:[:=：]|(?:是|为)[：:]?)\s*`
const valuePattern = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`[^`]*`|[^\s,;，；。}]+/.source
const assignment = new RegExp('(?:\\b(?:export|const|let|var)\\s+)?["\'`]?' + field + '["\'`]?' + separator + `(${lookup}(?=$|[\\s,;，；。}])|${valuePattern})`, 'gi')

// Consume the field only when its entire value is a recognizable literal.
const literalField = new RegExp(String.raw`(?<![\p{L}\w.-])(?:\b(?:export|const|let|var)\s+)?["'\x60]?[\p{L}\w.-]+["'\x60]?\s*[:=：]\s*["'\x60]?(?:${token.source}|${pem.source})["'\x60]?(?=$|[\s,;，；。}])`, 'giu')

// A bare instruction to remember/save, with its usual politeness, modal and demonstrative
// filler words — the request itself, not a fact — in Chinese and English.
const politeness = String.raw`(?:请|帮我|麻烦|可以|能否|能不能|可否|please|can you|could you|would you)`
const verb = String.raw`(?:记住|记得|存一下|保存一下|保存|存下|存|remember|save)`
const trailing = String.raw`(?:一下|这个|这条|这些|这件事|this|that|it|for me|for now)`
const connector = String.raw`[\s,，、;；:：]*`
const rememberOnly = new RegExp(String.raw`^${connector}(?:${politeness}${connector})*${verb}${connector}(?:${trailing}${connector})*$`, 'iu')

export function redactCredentialLiterals(value) {
  if (typeof value !== 'string') return ''
  const text = value.replace(literalField, '').replace(pem, '').replace(assignment, (whole, rhs, offset, input) => {
    const literal = rhs.replace(/^(["'`])([\s\S]*)\1$/, '$2')
    const prose = /(?:是|为)\s*$/.test(whole.slice(0, -rhs.length))
    const following = input.slice(offset + whole.length - rhs.length, offset + whole.length + 100)
    const lookupDescription = /^(?:(?:从|通过)\s*(?:环境变量|[A-Z_][A-Z0-9_]*\s*(?:中)?读取)|(?:读取自|取自)\s*(?:环境变量|[A-Z_][A-Z0-9_]*))/u.test(following)
    const namedVariable = /^(?:环境变量|变量名)\s*[:：]?\s*[A-Z_][A-Z0-9_]*\b/u.test(following)
    return reference.test(literal) || (prose && (lookupDescription || namedVariable)) ? whole : ''
  }).replace(token, '')
  if (text === value) return value.trim()
  const fence = /^\s*(?:`{3,}|~{3,})[\w.+#-]*\s*$/
  const kept = text.split('\n').filter(line => !fence.test(line) && /[\p{L}\p{N}]/u.test(line)).join('\n').trim()
  // Ignore leftover JSON delimiters when deciding whether only a request remains.
  // Keep the original redacted text for facts, including meaningful quotes and brackets.
  const promptText = kept.replace(/[{}[\]'"`]/g, ' ')
  return rememberOnly.test(promptText) ? '' : kept
}
