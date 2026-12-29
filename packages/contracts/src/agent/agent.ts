import { z } from 'zod'

export const AGENT_RUN_STATUSES = [
  'queued',
  'running',
  'waiting_approval',
  'waiting_user',
  'waiting_child',
  'completed',
  'failed',
  'cancelled',
  'unknown_outcome'
] as const

export type AgentRunStatus = (typeof AGENT_RUN_STATUSES)[number]

/** unknown_outcome = 有副作用的工具中断后无法确认是否生效。 */
export const TERMINAL_RUN_STATUSES = ['completed', 'failed', 'cancelled', 'unknown_outcome'] as const

export function isTerminalRunStatus(status: AgentRunStatus): boolean {
  return (TERMINAL_RUN_STATUSES as readonly string[]).includes(status)
}

export const AGENT_EXECUTION_MODES = ['model', 'tool_workflow', 'pipeline'] as const

export type AgentExecutionMode = (typeof AGENT_EXECUTION_MODES)[number]

export const agentRunStatusSchema = z.enum(AGENT_RUN_STATUSES)

export const agentScopeSchema = z
  .object({
    kind: z.string().min(1).max(64),
    id: z.string().min(1).max(64)
  })
  .strict()

export const createAgentRunRequestSchema = z
  .object({
    definitionId: z.string().min(1).max(64),
    definitionVersion: z.string().min(1).max(32),
    scope: agentScopeSchema,
    context: z.record(z.string(), z.unknown()),
    provider: z
      .object({
        connectionId: z.string().min(1).max(64),
        modelId: z.string().min(1).max(128)
      })
      .strict()
      .nullable(),
    sessionId: z.string().min(1).max(64).optional(),
    causedByRunId: z.string().min(1).max(64).optional(),
    idempotencyKey: z.string().min(1).max(128)
  })
  .strict()

export type CreateAgentRunRequest = z.infer<typeof createAgentRunRequestSchema>

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/)

/** child result payload 的 JSON 字节上限，派发工具与结果接收方共用同一阈值。 */
export const AGENT_CHILD_RESULT_PAYLOAD_LIMIT = 32_768

export const agentProposalOutputSchema = z
  .object({
    kind: z.literal('proposal'),
    proposalSchema: z.string().min(1).max(128),
    proposalHash: sha256Hex,
    payload: z.unknown(),
    degradedBy: z.array(z.string().min(1).max(64)).max(16).optional()
  })
  .strict()

export const agentMessageOutputSchema = z
  .object({
    kind: z.literal('message'),
    text: z.string().max(200_000)
  })
  .strict()

export const agentChildResultOutputSchema = z
  .object({
    kind: z.literal('child_result'),
    resultSchema: z.string().min(1).max(128),
    resultHash: sha256Hex,
    payload: z.unknown()
  })
  .strict()

/** 图片生成工具的无模型工作流结果；候选资产已由工具写入领域表。 */
export const artworkGenerationResultSchema = z
  .object({
    generationId: z.string().min(1).max(64),
    candidateIds: z.array(z.string().min(1).max(64)).min(1).max(8),
    requestHash: sha256Hex,
    baseArtVersionId: z.string().min(1).max(64).nullable(),
    referenceAssetIds: z.array(z.string().min(1).max(64)).max(14)
  })
  .strict()

export type ArtworkGenerationResult = z.infer<typeof artworkGenerationResultSchema>

export const agentOutputSchema = z.discriminatedUnion('kind', [
  agentProposalOutputSchema,
  agentMessageOutputSchema,
  agentChildResultOutputSchema
])

export type AgentProposalOutput = z.infer<typeof agentProposalOutputSchema>
export type AgentMessageOutput = z.infer<typeof agentMessageOutputSchema>
export type AgentChildResultOutput = z.infer<typeof agentChildResultOutputSchema>
export type AgentOutput = z.infer<typeof agentOutputSchema>

export const agentRunDtoSchema = z
  .object({
    id: z.string().min(1).max(64),
    definitionId: z.string().min(1).max(64),
    definitionVersion: z.string().min(1).max(32),
    scope: agentScopeSchema,
    status: agentRunStatusSchema,
    inputHash: sha256Hex,
    output: agentOutputSchema.nullable(),
    errorCode: z.string().min(1).max(80).nullable(),
    createdAt: z.number().int().nonnegative(),
    finishedAt: z.number().int().nonnegative().nullable(),
    parentRunId: z.string().min(1).max(64).nullable().optional(),
    depth: z.number().int().min(0).max(8).optional(),
    /** 运行所属会话；旧数据或未归入会话时为省略。 */
    sessionId: z.string().min(1).max(64).optional(),
    /** 触发该运行的因果前置 run；根运行或无需因果时为省略或 null。 */
    causedByRunId: z.string().min(1).max(64).nullable().optional()
  })
  .strict()

export type AgentRunDto = z.infer<typeof agentRunDtoSchema>

/** 子 run 列表的单次响应上限；响应 schema 与路由截断共用同一值。 */
export const CHILD_RUN_LIMIT = 100

export const agentChildRunListSchema = z
  .object({ items: z.array(agentRunDtoSchema).max(CHILD_RUN_LIMIT) })
  .strict()

export type AgentChildRunList = z.infer<typeof agentChildRunListSchema>

/** Session 状态与消息投影的固定上限；状态按 UTF-8 JSON 字节计。 */
export const AGENT_SESSION_LIMITS = {
  messages: 200,
  messageText: 20_000,
  draftText: 4_000,
  stateBytes: 64 * 1024,
  entrypoint: 64,
  scopeKind: 64,
  scopeId: 64
} as const

export const emptyAgentSessionState = (): AgentSessionState => ({
  draft: '',
  model: null,
  scrollTop: 0
})

const agentSessionModelSchema = z
  .object({
    connectionId: z.string().min(1).max(64),
    modelId: z.string().min(1).max(128)
  })
  .strict()

const agentSessionStateBaseSchema = z
  .object({
    draft: z.string().max(AGENT_SESSION_LIMITS.draftText),
    model: agentSessionModelSchema.nullable(),
    scrollTop: z.number().int().nonnegative()
  })
  .strict()

export const agentSessionStateSchema = agentSessionStateBaseSchema.refine(
  (value) => new TextEncoder().encode(JSON.stringify(value)).byteLength <= AGENT_SESSION_LIMITS.stateBytes,
  { message: 'session state exceeds the serialized byte cap' }
)

export type AgentSessionState = z.infer<typeof agentSessionStateSchema>

export const agentSessionTitleSchema = z.string().trim().min(1).max(80)

export const AGENT_SESSION_TITLE_SOURCES = ['auto', 'manual'] as const

export const agentSessionTitleSourceSchema = z.enum(AGENT_SESSION_TITLE_SOURCES)

export type AgentSessionTitleSource = z.infer<typeof agentSessionTitleSourceSchema>

/** 会话消息来源：steer = 运行中追加的转向消息，inject = 注入的补充上下文。 */
export const AGENT_SESSION_MESSAGE_SOURCES = ['input', 'steer', 'inject', 'repair', 'tool'] as const

export const agentSessionMessageSourceSchema = z.enum(AGENT_SESSION_MESSAGE_SOURCES)

export type AgentSessionMessageSource = z.infer<typeof agentSessionMessageSourceSchema>

const agentSessionMessageBase = {
  id: z.string().min(1).max(64),
  text: z.string().max(AGENT_SESSION_LIMITS.messageText),
  at: z.number().int().nonnegative(),
  runId: z.string().min(1).max(64)
}

const agentSessionToolCallsSchema = z
  .array(
    z
      .object({
        id: z.string().min(1).max(128),
        name: z.string().min(1).max(128),
        argumentsJson: z.string().max(AGENT_SESSION_LIMITS.messageText)
      })
      .strict()
  )
  .max(16)

export type AgentSessionMessageToolCall = z.infer<typeof agentSessionToolCallsSchema>[number]

export const agentSessionMessageSchema = z.discriminatedUnion('role', [
  z
    .object({
      ...agentSessionMessageBase,
      role: z.literal('system'),
      /** subagent-settled = 运行时对子任务结算的说明，只读展示、不参与对话配对。 */
      kind: z.literal('subagent-settled').optional()
    })
    .strict(),
  z
    .object({
      ...agentSessionMessageBase,
      role: z.literal('user'),
      source: agentSessionMessageSourceSchema
    })
    .strict(),
  z
    .object({
      ...agentSessionMessageBase,
      role: z.literal('assistant'),
      toolCalls: agentSessionToolCallsSchema.optional(),
      /** 子级转述消息的发送方会话；普通助手消息缺省。 */
      senderSessionId: z.string().min(1).max(64).optional()
    })
    .strict(),
  z
    .object({
      ...agentSessionMessageBase,
      role: z.literal('tool'),
      toolCallId: z.string().min(1).max(128)
    })
    .strict()
])

export type AgentSessionMessage = z.infer<typeof agentSessionMessageSchema>

export const agentSessionMessagesSchema = z
  .array(agentSessionMessageSchema)
  .max(AGENT_SESSION_LIMITS.messages)

export const createAgentSessionInputSchema = z
  .object({
    entrypoint: z.string().min(1).max(AGENT_SESSION_LIMITS.entrypoint),
    scope: agentScopeSchema,
    title: agentSessionTitleSchema.optional()
  })
  .strict()

export type CreateAgentSessionInput = z.infer<typeof createAgentSessionInputSchema>

export const patchAgentSessionInputSchema = z
  .object({
    state: agentSessionStateSchema.optional(),
    title: agentSessionTitleSchema.optional()
  })
  .strict()
  .refine((value) => value.state !== undefined || value.title !== undefined, {
    message: 'session patch must include state or title'
  })

export type PatchAgentSessionInput = z.infer<typeof patchAgentSessionInputSchema>

/** Session DTO 单次返回的 run 上限；会话历史过长时由读取方按窗口截断。 */
export const AGENT_SESSION_RUN_LIMIT = 100

export const agentSessionDtoSchema = z
  .object({
    id: z.string().min(1).max(64),
    entrypoint: z.string().min(1).max(AGENT_SESSION_LIMITS.entrypoint).nullable(),
    scope: agentScopeSchema.nullable(),
    title: agentSessionTitleSchema,
    titleSource: agentSessionTitleSourceSchema,
    state: agentSessionStateSchema,
    messages: agentSessionMessagesSchema,
    rowVersion: z.number().int().positive(),
    activeRunId: z.string().min(1).max(64).nullable(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
    archivedAt: z.number().int().nonnegative().nullable(),
    runs: z.array(agentRunDtoSchema).max(AGENT_SESSION_RUN_LIMIT)
  })
  .strict()

export type AgentSessionDto = z.infer<typeof agentSessionDtoSchema>

export const agentSessionSummaryDtoSchema = z
  .object({
    id: z.string().min(1).max(64),
    entrypoint: z.string().min(1).max(AGENT_SESSION_LIMITS.entrypoint),
    scope: agentScopeSchema,
    title: agentSessionTitleSchema,
    titleSource: agentSessionTitleSourceSchema,
    hasDraft: z.boolean(),
    activeRunId: z.string().min(1).max(64).nullable(),
    lastRunStatus: agentRunStatusSchema.nullable(),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
    archivedAt: z.number().int().nonnegative().nullable()
  })
  .strict()

export type AgentSessionSummaryDto = z.infer<typeof agentSessionSummaryDtoSchema>

export const AGENT_APPROVAL_STATUSES = ['pending', 'approved', 'denied', 'expired'] as const

export type AgentApprovalStatus = (typeof AGENT_APPROVAL_STATUSES)[number]

export const agentApprovalStatusSchema = z.enum(AGENT_APPROVAL_STATUSES)

export const agentApprovalDecisionSchema = z.object({ decision: z.enum(['approved', 'denied']) }).strict()

export type AgentApprovalDecision = z.infer<typeof agentApprovalDecisionSchema>

export const approvalReviewKindSchema = z.enum(['network', 'script', 'command', 'generic'])
export type ApprovalReviewKind = z.infer<typeof approvalReviewKindSchema>

export const agentApprovalDtoSchema = z
  .object({
    id: z.string().min(1).max(64),
    runId: z.string().min(1).max(64),
    toolId: z.string().min(1).max(64),
    status: agentApprovalStatusSchema,
    surface: z.enum(['inline', 'review']).optional(),
    reviewKind: approvalReviewKindSchema.optional(),
    createdAt: z.number().int().nonnegative(),
    resolvedAt: z.number().int().nonnegative().nullable()
  })
  .strict()

export type AgentApprovalDto = z.infer<typeof agentApprovalDtoSchema>

export const agentEventSourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('user-input') }).strict(),
  z
    .object({
      kind: z.literal('agent-message'),
      form: z.literal('relay'),
      senderSessionId: z.string().min(1).max(64)
    })
    .strict(),
  z
    .object({
      kind: z.literal('subagent-settled'),
      form: z.literal('notice'),
      summary: z.string(),
      senderSessionId: z.string().min(1).max(64),
      status: z.string().min(1).max(64),
      resultHash: sha256Hex.nullable(),
      errorCode: z.string().min(1).max(64).nullable()
    })
    .strict()
])

export type AgentEventSource = z.infer<typeof agentEventSourceSchema>

export const agentEventDtoSchema = z
  .object({
    schemaVersion: z.literal('agent-chunk/2'),
    eventId: z.string().min(1).max(64),
    runId: z.string().min(1).max(64),
    parentRunId: z.string().min(1).max(64).nullable(),
    seq: z.number().int().positive(),
    kind: z.string().min(1).max(64),
    emittedAt: z.number().int().nonnegative(),
    eventHash: sha256Hex,
    payload: z.unknown(),
    surfaceOp: z.enum(['append', 'replace', 'none']),
    sourceEventSeqs: z.array(z.number().int().positive()).optional(),
    messageId: z.string().min(1).max(64).optional(),
    source: agentEventSourceSchema.optional()
  })
  .strict()

export type AgentEventDto = z.infer<typeof agentEventDtoSchema>

export const agentSteerInputSchema = z.object({ text: z.string().min(1).max(2000) }).strict()

export const agentInjectContextInputSchema = z.object({ text: z.string().min(1).max(4000) }).strict()

export const agentAskUserAnswerSchema = z
  .object({
    answers: z
      .array(
        z
          .object({
            questionId: z.string().min(1).max(64),
            value: z.string().max(2000).nullable()
          })
          .strict()
      )
      .min(1)
      .max(8)
  })
  .strict()

export type AgentAskUserAnswers = z.infer<typeof agentAskUserAnswerSchema>

export const agentRunStartResultSchema = z.object({ runId: z.string().min(1).max(64) }).strict()

export const agentRuntimeCapabilitiesSchema = z
  .object({
    sandbox: z
      .object({
        available: z.boolean(),
        backend: z.string().min(1).max(64),
        profileVersion: z.string().min(1).max(64),
        reason: z.string().max(500).nullable()
      })
      .strict()
  })
  .strict()

export type AgentRuntimeCapabilities = z.infer<typeof agentRuntimeCapabilitiesSchema>
