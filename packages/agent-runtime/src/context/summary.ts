import { hashCanonical } from '@agent2live/contracts'
import { z } from 'zod'
import {
  AgentRuntimeError,
  serializableMessages,
  type AgentMessage,
  type AgentProviderCapabilities,
  type AgentProviderGateway,
  type AgentUsage,
  type ProviderChatInput
} from '../contracts'
import { pause } from '../harness/timing'
import { apiRetryDelay, apiRetryInfo } from '../loop/provider-retry'
import type { CompiledOutputContract } from '../output/contract'

/** 单次摘要请求的输出上限：结构化摘要不需要长文本。 */
export const SUMMARY_MAX_TOKENS = 2048

export const RUN_CONTEXT_SUMMARY_SYSTEM_POLICY = [
  '你是上下文压缩器。把给定对话片段压缩成结构化摘要。',
  '返回 JSON 对象：summary 为总体摘要，messages 按片段顺序给出每条消息的角色与要点。',
  '保留任务目标、关键约束、工具调用与结果结论、未决问题；不要编造未出现的信息。'
].join('\n')

export const runContextSummaryOutputSchema = z
  .object({
    summary: z.string().trim().min(1).max(4000),
    messages: z
      .array(
        z
          .object({
            role: z.enum(['user', 'assistant', 'tool']),
            summary: z.string().trim().min(1).max(1000)
          })
          .strict()
      )
      .min(1)
      .max(32)
  })
  .strict()

export type RunContextSummaryOutput = z.infer<typeof runContextSummaryOutputSchema>

export interface ContextSummaryEntry {
  role: 'user' | 'assistant' | 'tool'
  summary: string
}

/** 摘要占位文本逐字稳定：重放只依赖事件载荷，恢复得到同一份模型可见历史。 */
export function contextSummaryMessageText(summary: string, messages: readonly ContextSummaryEntry[]): string {
  return [
    '## Context summary',
    summary,
    ...messages.map((message) => `- ${message.role}: ${message.summary}`)
  ].join('\n')
}

/** 摘要源消息 hash 与请求重放共用同一序列化口径。 */
export function summaryMessageHash(message: AgentMessage): string {
  return hashCanonical(serializableMessages([message]))
}

export const SUMMARY_DEFAULT_MAX_RETRIES = 2

export const SUMMARY_DEFAULT_RETRY_BASE_MS = 500

export interface StructuredSummaryRequest<T> {
  gateway: AgentProviderGateway
  provider: { connectionId: string; modelId: string }
  runId: string
  stepIndex: number
  definitionId: string
  capabilities: AgentProviderCapabilities | null
  signal: AbortSignal
  schema: z.ZodType<T>
  responseSchemaName: string
  systemPolicy: string
  outputContract: CompiledOutputContract
  userPayload: unknown
  maxTokens?: number
  maxRetries?: number
  baseMs?: number
  repairPrompt?: string
}

function summaryTextOf(text: string): string {
  return text
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/, '')
}

function parseSummaryText<T>(schema: z.ZodType<T>, text: string): T | null {
  try {
    const parsed = JSON.parse(summaryTextOf(text)) as unknown
    const validated = schema.safeParse(parsed)
    return validated.success ? validated.data : null
  } catch {
    return null
  }
}

/** 摘要请求复用 Provider 重试判定，但不推进父 run 的预算与事件链。 */
async function summaryChat(
  gateway: AgentProviderGateway,
  input: ProviderChatInput,
  signal: AbortSignal,
  maxRetries: number,
  baseMs: number
): Promise<Awaited<ReturnType<AgentProviderGateway['chat']>>> {
  let attempt = 0
  for (;;) {
    try {
      return await gateway.chat(input)
    } catch (error) {
      if (signal.aborted) throw error
      const info = apiRetryInfo(error)
      if (!info.retryable || attempt >= maxRetries) throw error
      attempt += 1
      await pause(apiRetryDelay(baseMs, attempt, info.retryAfterMs), signal)
      if (signal.aborted) throw new AgentRuntimeError('AGENT_RUN_CANCELLED')
    }
  }
}

/**
 * 一次摘要请求 + 一次 schema 修复：结构化输出不可用时附加输出契约并退回 json 模式。
 * 非法 JSON 只给模型一次修复机会，第二次仍失败按 schema 错误收敛。
 */
export async function requestStructuredSummary<T>(
  input: StructuredSummaryRequest<T>
): Promise<{ value: T; usage: AgentUsage | null }> {
  const structured = input.capabilities?.structuredOutputs === true
  const systemText = structured
    ? input.systemPolicy
    : `${input.systemPolicy}\n\n${input.outputContract.promptText}`
  const messages: AgentMessage[] = [
    { role: 'system', text: systemText },
    { role: 'user', text: JSON.stringify(input.userPayload) }
  ]
  const maxRetries = input.maxRetries ?? SUMMARY_DEFAULT_MAX_RETRIES
  const baseMs = input.baseMs ?? SUMMARY_DEFAULT_RETRY_BASE_MS
  const chat = async (history: AgentMessage[], stepIndex: number) =>
    summaryChat(
      input.gateway,
      {
        runId: input.runId,
        stepIndex,
        definitionId: input.definitionId,
        connectionId: input.provider.connectionId,
        modelId: input.provider.modelId,
        messages: history,
        tools: [],
        maxTokens: input.maxTokens ?? SUMMARY_MAX_TOKENS,
        responseFormat: structured
          ? {
              type: 'json_schema',
              name: input.responseSchemaName,
              strict: true,
              schema: input.outputContract.jsonSchema
            }
          : 'json',
        signal: input.signal
      },
      input.signal,
      maxRetries,
      baseMs
    )
  const first = await chat(messages, input.stepIndex)
  const parsed = parseSummaryText(input.schema, first.text)
  if (parsed !== null) return { value: parsed, usage: first.usage }
  const repair = await chat(
    [
      ...messages,
      { role: 'assistant', text: first.text },
      {
        role: 'user',
        text:
          input.repairPrompt ??
          `The previous JSON did not satisfy the ${input.responseSchemaName} schema. Return exactly one valid JSON object and no other text.`
      }
    ],
    input.stepIndex + 1
  )
  const repaired = parseSummaryText(input.schema, repair.text)
  if (repaired === null) throw new AgentRuntimeError('AGENT_OUTPUT_SCHEMA_INVALID')
  return { value: repaired, usage: repair.usage }
}
