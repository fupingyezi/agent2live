import { z } from 'zod'
import { staticToolUI, AgentRuntimeError, defineTool, type ToolContext } from '@agent2live/agent-runtime'

import { CALCULATOR_ID } from '../../platform/agent/tool-selection'

const MAX_EXPRESSION_LENGTH = 512

function invalid(detail: string): never {
  throw new AgentRuntimeError('TOOL_INPUT_INVALID', { detail })
}

/** 仅解析十进制数和四则运算，空格不能把相邻数字合成一个数。 */
export function calculate(expression: string): number {
  if (expression.length > MAX_EXPRESSION_LENGTH) invalid('表达式过长')
  const tokens = expression.match(/\d+(?:\.\d*)?|\.\d+|\S/g) ?? []
  return new ArithmeticParser(tokens).parse()
}

function finite(value: number): number {
  if (!Number.isFinite(value)) invalid('除数不能为零，数值必须有限')
  return value
}

class ArithmeticParser {
  private index = 0

  constructor(private readonly tokens: readonly string[]) {}

  parse(): number {
    const result = this.sum(0)
    if (this.index !== this.tokens.length) invalid('不支持的运算符或多余字符')
    return result
  }

  factor(depth: number): number {
    if (depth > 32) invalid('表达式嵌套过深')
    const token = this.tokens[this.index++]
    if (token === '+' || token === '-') return (token === '-' ? -1 : 1) * this.factor(depth + 1)
    if (token === '(') {
      const value = this.sum(depth + 1)
      if (this.tokens[this.index++] !== ')') invalid('缺少右括号')
      return value
    }
    if (!token || !/^[\d.]/.test(token)) invalid('需要十进制数字或括号')
    return finite(Number(token))
  }

  product(depth: number): number {
    let value = this.factor(depth)
    while (
      this.tokens[this.index] === '*' ||
      this.tokens[this.index] === '/' ||
      this.tokens[this.index] === '%'
    ) {
      const op = this.tokens[this.index++]
      const right = this.factor(depth)
      value = finite(op === '*' ? value * right : op === '/' ? value / right : value % right)
    }
    return value
  }

  sum(depth: number): number {
    let value = this.product(depth)
    while (this.tokens[this.index] === '+' || this.tokens[this.index] === '-') {
      const op = this.tokens[this.index++]
      const right = this.product(depth)
      value = finite(op === '+' ? value + right : value - right)
    }
    return value
  }
}

const timeSchema = z
  .object({
    iso: z.string(),
    date: z.string(),
    weekday: z.string(),
    timezone: z.string()
  })
  .strict()

export function clockTime(now: number, timezone?: string) {
  try {
    const format = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'long',
      hourCycle: 'h23',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      timeZoneName: 'longOffset'
    })
    const parts = Object.fromEntries(format.formatToParts(now).map(({ type, value }) => [type, value]))
    const date = `${parts.year}-${parts.month}-${parts.day}`
    const offset = parts.timeZoneName!.slice(3) || '+00:00'
    return {
      iso: `${date}T${parts.hour}:${parts.minute}:${parts.second}${offset}`,
      date,
      weekday: parts.weekday!,
      timezone: format.resolvedOptions().timeZone
    }
  } catch {
    invalid('无效时区，请使用 Asia/Shanghai 等 IANA 时区名称')
  }
}

function currentTime(context: ToolContext, timezone?: string) {
  const snapshot = context.snapshot
  const zone =
    snapshot &&
    typeof snapshot === 'object' &&
    'timezone' in snapshot &&
    typeof snapshot.timezone === 'string'
      ? snapshot.timezone
      : undefined
  return clockTime(context.clock.now(), timezone ?? zone)
}

const readOnly = {
  version: '1.0.0',
  sideEffect: 'read',
  approval: 'never',
  concurrency: 'safe',
  timeoutMs: 1000,
  maxOutputBytes: 2048
} as const

/** 仅列出允许在桌宠对话使用的本地只读工具，工作台自行选择子集。 */
export const CORE_TOOLS = [
  {
    name: '当前时间',
    handle: defineTool({
      ...readOnly,
      id: 'clock.now',
      ui: staticToolUI('read', '查询时间'),
      description: '查询指定 IANA 时区的日期、星期和带时差的时间，默认使用对话时区。',
      inputSchema: z.object({ timezone: z.string().trim().min(1).max(64).optional() }).strict(),
      outputSchema: timeSchema,
      execute: async ({ timezone }, context) => currentTime(context, timezone)
    })
  },
  {
    name: '计算器',
    handle: defineTool({
      ...readOnly,
      id: CALCULATOR_ID,
      ui: {
        pending: () => ({ kind: 'read', title: '计算', subtitle: null, content: [] }),
        success: (_, output) => ({
          kind: 'read',
          title: '计算',
          subtitle: null,
          content: [{ type: 'text', text: String(output.result), format: 'plain' }]
        })
      },
      description: '计算十进制算式，支持加减乘除、取余（%）、正负号和括号。使用浮点数。',
      inputSchema: z.object({ expression: z.string().min(1).max(MAX_EXPRESSION_LENGTH) }).strict(),
      outputSchema: z.object({ result: z.number().finite() }).strict(),
      execute: async ({ expression }) => ({ result: calculate(expression) })
    })
  },
  {
    name: '系统上下文',
    handle: defineTool({
      ...readOnly,
      id: 'system.get_context',
      ui: staticToolUI('read', '读取系统上下文'),
      description: '查看当前时间、时区、系统语言区域和剩余上下文预算。',
      inputSchema: z.object({}).strict(),
      outputSchema: timeSchema.extend({
        locale: z.string(),
        remainingContextTokens: z.number().finite().nullable()
      }),
      execute: async (_, context) => ({
        ...currentTime(context),
        locale: Intl.DateTimeFormat().resolvedOptions().locale,
        remainingContextTokens: Number.isFinite(context.budget.remainingContextTokens)
          ? context.budget.remainingContextTokens
          : null
      })
    })
  }
]
