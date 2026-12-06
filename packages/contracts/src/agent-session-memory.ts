import { z } from 'zod'

export const SESSION_MEMORY_LIMITS = {
  summaryChars: 12_000,
  facts: 100,
  factChars: 2_000,
  imageDescriptionChars: 1_000,
  historicalImageBudgetRatio: 0.2
} as const

const entityIdSchema = z.string().min(1).max(64)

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

export const agentSessionSummaryOutputSchema = z
  .object({
    schemaVersion: z.literal('agent-session-summary/1'),
    summary: z.string().min(1).max(SESSION_MEMORY_LIMITS.summaryChars),
    openQuestions: z.array(z.string().min(1).max(SESSION_MEMORY_LIMITS.factChars)).max(16),
    nextStep: z.string().min(1).max(SESSION_MEMORY_LIMITS.factChars).nullable()
  })
  .strict()

export type AgentSessionSummaryOutput = z.infer<typeof agentSessionSummaryOutputSchema>
