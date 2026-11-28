const SENSITIVE_KEY = /secret|token|password|api[-_]?key|authorization|proof|cookie/i

const REDACTED = '[redacted]'

/**
 * 递归复制 JSON 结构，把敏感键的值替换为固定占位符。
 * 键名匹配不区分大小写，同时覆盖 camelCase、snake_case 与 kebab-case；
 * 数组和普通对象逐层复制，原始值、null、undefined 原样返回，入参不会被修改。
 */
export function redactSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item))
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      out[key] = SENSITIVE_KEY.test(key) ? REDACTED : redactSecrets(item)
    }
    return out
  }
  return value
}
