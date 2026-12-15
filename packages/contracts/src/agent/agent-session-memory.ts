import { z } from 'zod'

/** 会话记忆的有界容量：摘要、事实条数与历史图片占用比，防止压缩结果撑爆上下文。 */
export const SESSION_MEMORY_LIMITS = {
  summaryChars: 12_000,
  facts: 100,
  factChars: 2_000,
  imageDescriptionChars: 1_000,
  historicalImageBudgetRatio: 0.2
} as const

const entityIdSchema = z.string().min(1).max(64)

/** 图层 id 必须唯一，避免同一图层在记忆里被重复引用。 */
const layerIdsSchema = z
  .array(entityIdSchema)
  .max(256)
  .refine((values) => new Set(values).size === values.length, {
    message: 'layer ids must be unique'
  })

export const agentSessionImageKindSchema = z.enum([
  'user',
  'selection',
  'layer',
  'before',
  'after',
  'generated',
  'other'
])

export type AgentSessionImageKind = z.infer<typeof agentSessionImageKindSchema>

/** 会话图片条目：描述文本作为无图上下文的替代，layerIds 关联其涉及的图层。 */
export const agentSessionImageSchema = z
  .object({
    sessionId: entityIdSchema,
    assetId: entityIdSchema,
    runId: entityIdSchema,
    kind: agentSessionImageKindSchema,
    description: z.string().min(1).max(SESSION_MEMORY_LIMITS.imageDescriptionChars),
    layerIds: layerIdsSchema,
    createdAt: z.number().int().nonnegative()
  })
  .strict()

export type AgentSessionImage = z.infer<typeof agentSessionImageSchema>

/** 单条事实，记录来源 run 与关联图层，便于压缩后仍可追溯出处。 */
export const sessionMemoryFactSchema = z
  .object({
    runId: entityIdSchema,
    kind: z.enum(['intent', 'decision', 'operation', 'result', 'error']),
    text: z.string().min(1).max(SESSION_MEMORY_LIMITS.factChars),
    layerIds: layerIdsSchema
  })
  .strict()

export type SessionMemoryFact = z.infer<typeof sessionMemoryFactSchema>

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/)

/** 会话记忆快照：throughRunId 标记覆盖到哪次 run，sourceHash 绑定压缩前输入以防陈旧写回。 */
export const agentSessionMemorySchema = z
  .object({
    sessionId: entityIdSchema,
    throughRunId: entityIdSchema,
    sourceHash: sha256Hex,
    summary: z.string().min(1).max(SESSION_MEMORY_LIMITS.summaryChars),
    openQuestions: z.array(z.string().min(1).max(SESSION_MEMORY_LIMITS.factChars)).max(16),
    nextStep: z.string().min(1).max(SESSION_MEMORY_LIMITS.factChars).nullable(),
    facts: z.array(sessionMemoryFactSchema).max(SESSION_MEMORY_LIMITS.facts),
    summaryRunId: entityIdSchema.nullable(),
    tokenCount: z.number().int().nonnegative(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative()
  })
  .strict()

export type AgentSessionMemory = z.infer<typeof agentSessionMemorySchema>

/** 压缩模型的结构化输出：只产出摘要与待续事项，不直接写入会话历史。 */
export const agentSessionSummaryOutputSchema = z
  .object({
    schemaVersion: z.literal('agent-session-summary/1'),
    summary: z.string().min(1).max(SESSION_MEMORY_LIMITS.summaryChars),
    openQuestions: z.array(z.string().min(1).max(SESSION_MEMORY_LIMITS.factChars)).max(16),
    nextStep: z.string().min(1).max(SESSION_MEMORY_LIMITS.factChars).nullable()
  })
  .strict()

export type AgentSessionSummaryOutput = z.infer<typeof agentSessionSummaryOutputSchema>
