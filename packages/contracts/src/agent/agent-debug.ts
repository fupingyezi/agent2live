import { z } from 'zod'

const toolSideEffectSchema = z.enum(['none', 'read', 'proposal', 'workspace-write', 'external'])

const agentLimitsSchema = z
  .object({
    maxWallTimeMs: z.number().int().positive(),
    softStopWallTimeRatio: z.number().gt(0).lte(1).optional(),
    softStopTokens: z.number().int().positive().optional(),
    contextBudgetTokens: z.number().int().positive().optional(),
    approvalTimeoutMs: z.number().int().positive().optional(),
    costBudget: z
      .object({
        meter: z.enum(['usd', 'tokens']),
        limit: z.number().nonnegative()
      })
      .strict()
      .optional()
  })
  .strict()

export const agentDefinitionDebugDtoSchema = z
  .object({
    id: z.string().min(1).max(64),
    version: z.string().min(1).max(32),
    executionMode: z.enum(['model', 'tool_workflow']),
    systemPolicy: z.string(),
    allowedTools: z.array(z.string().min(1).max(128)),
    toolSideEffects: z.array(
      z
        .object({
          toolId: z.string().min(1).max(128),
          sideEffect: toolSideEffectSchema.nullable()
        })
        .strict()
    ),
    proposalSchema: z.string().min(1).max(128),
    ambiguityPolicy: z.enum(['fail_with_questions', 'ask']),
    projection: z
      .object({
        id: z.string().min(1).max(128),
        version: z.string().min(1).max(32)
      })
      .strict()
      .nullable(),
    limits: agentLimitsSchema,
    internal: z.boolean()
  })
  .strict()

export type AgentDefinitionDebugDto = z.infer<typeof agentDefinitionDebugDtoSchema>

export const agentDefinitionDebugListSchema = z
  .object({
    items: z.array(agentDefinitionDebugDtoSchema).max(512)
  })
  .strict()

export type AgentDefinitionDebugList = z.infer<typeof agentDefinitionDebugListSchema>
