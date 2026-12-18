interface Redaction {
  pattern: RegExp
  replacement: string
}

const REDACTIONS: readonly Redaction[] = [
  { pattern: /\b[0-9a-fA-F]{32,}\b/g, replacement: '[hash]' },
  { pattern: /\b[A-Za-z][A-Za-z0-9]{1,15}_[0-9A-HJKMNP-TV-Z]{26}\b/g, replacement: '[id]' },
  { pattern: /\bcall_[A-Za-z0-9_]{8,}\b/g, replacement: '[id]' },
  { pattern: /https?:\/\/[^\s"')]+/g, replacement: '[url]' },
  { pattern: /\bBearer\s+[\w.+/=-]+/gi, replacement: 'Bearer [凭据]' },
  { pattern: /\bsk-[A-Za-z0-9_-]{16,}\b/g, replacement: '[凭据]' },
  { pattern: /(?:\/Users\/|\/home\/|\/var\/|\/tmp\/)[^\s"')`]+/g, replacement: '[path]' },
  { pattern: /\b[A-Za-z]:\\[^\s"')`]+/g, replacement: '[path]' },
  { pattern: /\b[A-Za-z0-9+/]{120,}={0,2}\b/g, replacement: '[data]' }
]

/**
 * 流式内容保留原始排版，只去掉能定位到本机或运行内部的技术片段；展示层不裁剪正文。
 * 空白规整放在脱敏之后：模型常在正文前输出长串空格占位。
 */
export function sanitizeAgentContent(text: string): string {
  let value = text.replace(/\r\n?/g, '\n')
  for (const redaction of REDACTIONS) {
    value = value.replace(redaction.pattern, redaction.replacement)
  }
  return value
    .replace(/ {20,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}
