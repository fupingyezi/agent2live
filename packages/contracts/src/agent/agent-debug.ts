import { z } from 'zod'

/** 工具副作用的可见范围；调试面板按此分级展示工具风险。 */
const toolSideEffectSchema = z.enum(['none', 'read', 'proposal', 'workspace-write', 'external'])

/** 调试展示的预算字段；只含可序列化的上限，不带运行时账本状态。 */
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

/** 已注册 Agent 定义的只读投影：暴露提示词与工具副作用，不暴露工具实现。 */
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

/** 单次最多返回 512 个定义，避免调试面板一次性拉取过多提示词。 */
export const agentDefinitionDebugListSchema = z
  .object({
    items: z.array(agentDefinitionDebugDtoSchema).max(512)
  })
  .strict()

export type AgentDefinitionDebugList = z.infer<typeof agentDefinitionDebugListSchema>
