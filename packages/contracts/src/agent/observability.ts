import { z } from 'zod'
import { agentRunStatusSchema, agentScopeSchema } from './agent'

const sha256Hex = z.string().regex(/^[0-9a-f]{64}$/)
const isoTime = z.string().datetime()

/** 动作日志类别：覆盖计划、工具生命周期、决策、护栏、审批与错误。 */
export const AGENT_ACTION_TYPES = [
  'plan',
  'tool_call',
  'tool_result',
  'decision',
  'guardrail_block',
  'approval',
  'error'
] as const

export type AgentActionType = (typeof AGENT_ACTION_TYPES)[number]

export const agentActionTypeSchema = z.enum(AGENT_ACTION_TYPES)

/** 风险等级由工具声明的副作用派生；未知副作用保守按 high 处理。 */
export const AGENT_RISK_LEVELS = ['read', 'low', 'high', 'irreversible'] as const

export type AgentRiskLevel = (typeof AGENT_RISK_LEVELS)[number]

export const agentRiskLevelSchema = z.enum(AGENT_RISK_LEVELS)

/** pending 表示已请求但尚无放行/拒绝结论，不能提前归为 allowed 或 blocked。 */
export const AGENT_TOOL_CALL_DECISIONS = ['allowed', 'blocked', 'approved', 'pending'] as const

export type AgentToolCallDecision = (typeof AGENT_TOOL_CALL_DECISIONS)[number]

export const agentToolCallDecisionSchema = z.enum(AGENT_TOOL_CALL_DECISIONS)

export const agentGuardrailLayerSchema = z.enum(['input', 'output', 'tool', 'policy'])

export type AgentGuardrailLayer = z.infer<typeof agentGuardrailLayerSchema>

/** 预算快照只包含运行时可获得的字段：步数与工具调用只记账，没有对应上限。 */
export const agentBudgetSnapshotSchema = z
  .object({
    stepsUsed: z.number().int().nonnegative(),
    toolCallsUsed: z.number().int().nonnegative(),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    costUsd: z.number().nonnegative(),
    elapsedMs: z.number().int().nonnegative(),
    tokenBudget: z.number().int().nonnegative().nullable(),
    maxBudgetUsd: z.number().nonnegative().nullable(),
    maxWallTimeMs: z.number().int().nonnegative().nullable()
  })
  .strict()

export type AgentBudgetSnapshot = z.infer<typeof agentBudgetSnapshotSchema>

export const agentPlanLogSchema = z
  .object({
    goal: z.string(),
    steps: z.array(z.string())
  })
  .strict()

export type AgentPlanLog = z.infer<typeof agentPlanLogSchema>

export const agentToolCallLogSchema = z
  .object({
    tool: z.string().min(1),
    callId: z.string().min(1),
    argsHash: sha256Hex.nullable(),
    sanitizedArgs: z.unknown(),
    riskLevel: agentRiskLevelSchema,
    decision: agentToolCallDecisionSchema,
    rule: z.string().nullable(),
    errorCode: z.string().nullable()
  })
  .strict()

export type AgentToolCallLog = z.infer<typeof agentToolCallLogSchema>

export const agentToolResultLogSchema = z
  .object({
    callId: z.string().min(1),
    tool: z.string().min(1).nullable(),
    ok: z.boolean(),
    errorCode: z.string().nullable(),
    summary: z.string(),
    resultHash: sha256Hex.nullable()
  })
  .strict()

export type AgentToolResultLog = z.infer<typeof agentToolResultLogSchema>

export const agentGuardrailLogSchema = z
  .object({
    layer: agentGuardrailLayerSchema,
    ruleId: z.string().min(1),
    reason: z.string().min(1),
    originalContentHash: sha256Hex.nullable()
  })
  .strict()

export type AgentGuardrailLog = z.infer<typeof agentGuardrailLogSchema>

export const agentDecisionLogSchema = z
  .object({
    callId: z.string().min(1),
    outcome: z.enum(['allow', 'require_approval', 'deny']),
    rule: z.string().min(1)
  })
  .strict()

export type AgentDecisionLog = z.infer<typeof agentDecisionLogSchema>

export const agentApprovalActionLogSchema = z
  .object({
    approvalId: z.string().min(1),
    toolId: z.string().min(1),
    callId: z.string().min(1).nullable(),
    status: z.enum(['pending', 'approved', 'denied', 'expired']),
    inputHash: sha256Hex.nullable()
  })
  .strict()

export type AgentApprovalActionLog = z.infer<typeof agentApprovalActionLogSchema>

export const agentActionErrorLogSchema = z
  .object({
    code: z.string().min(1),
    retryable: z.boolean().nullable()
  })
  .strict()

export type AgentActionErrorLog = z.infer<typeof agentActionErrorLogSchema>

export const agentActionLogEntrySchema = z
  .object({
    eventId: z.string().min(1),
    timestamp: isoTime,
    sessionId: z.string().min(1),
    runId: z.string().min(1),
    chainId: z.string().min(1),
    sourceSeq: z.number().int().nonnegative().nullable(),
    sourceKind: z.string().min(1),
    eventType: agentActionTypeSchema,
    plan: agentPlanLogSchema.optional(),
    toolCall: agentToolCallLogSchema.optional(),
    toolResult: agentToolResultLogSchema.optional(),
    guardrail: agentGuardrailLogSchema.optional(),
    decision: agentDecisionLogSchema.optional(),
    approval: agentApprovalActionLogSchema.optional(),
    error: agentActionErrorLogSchema.optional(),
    budget: agentBudgetSnapshotSchema
  })
  .strict()

export type AgentActionLogEntry = z.infer<typeof agentActionLogEntrySchema>

export const agentReplayEntrySchema = z
  .object({
    time: isoTime,
    runId: z.string().min(1),
    seq: z.number().int().positive().nullable(),
    sourceKind: z.string().min(1),
    actionType: agentActionTypeSchema.nullable(),
    summary: z.string().min(1)
  })
  .strict()

export type AgentReplayEntry = z.infer<typeof agentReplayEntrySchema>

export const agentIntegritySchema = z.union([
  z.object({ ok: z.literal(true) }).strict(),
  z.object({ ok: z.literal(false), seq: z.number().int().nonnegative() }).strict()
])

export type AgentIntegrity = z.infer<typeof agentIntegritySchema>

export const agentRunAuditSummarySchema = z
  .object({
    id: z.string().min(1),
    sessionId: z.string().min(1),
    parentRunId: z.string().min(1).nullable(),
    causedByRunId: z.string().min(1).nullable(),
    depth: z.number().int().nonnegative(),
    definitionId: z.string().min(1),
    definitionVersion: z.string().min(1),
    scope: agentScopeSchema,
    status: agentRunStatusSchema,
    errorCode: z.string().nullable(),
    createdAt: isoTime,
    finishedAt: isoTime.nullable(),
    durationMs: z.number().int().nonnegative().nullable(),
    provider: z
      .object({
        connectionId: z.string().min(1),
        modelId: z.string().min(1)
      })
      .strict()
      .nullable()
  })
  .strict()

export type AgentRunAuditSummary = z.infer<typeof agentRunAuditSummarySchema>

export const AGENT_AUDIT_ANOMALY_KINDS = [
  'tool_block_rate',
  'consecutive_tool_failures',
  'repeated_tool_call',
  'budget_high_usage',
  'budget_exhausted'
] as const

export type AgentAuditAnomalyKind = (typeof AGENT_AUDIT_ANOMALY_KINDS)[number]

export const agentAuditAnomalyKindSchema = z.enum(AGENT_AUDIT_ANOMALY_KINDS)

const anomalyDetailValueSchema = z.union([z.string(), z.number(), z.boolean(), z.null()])

export const agentAuditAnomalySchema = z
  .object({
    kind: agentAuditAnomalyKindSchema,
    severity: z.enum(['warning', 'critical']),
    runId: z.string().min(1).nullable(),
    message: z.string().min(1),
    details: z.record(z.string(), anomalyDetailValueSchema)
  })
  .strict()

export type AgentAuditAnomaly = z.infer<typeof agentAuditAnomalySchema>

export const agentApprovalCountsSchema = z
  .object({
    pending: z.number().int().nonnegative(),
    approved: z.number().int().nonnegative(),
    denied: z.number().int().nonnegative(),
    expired: z.number().int().nonnegative()
  })
  .strict()

export type AgentApprovalCounts = z.infer<typeof agentApprovalCountsSchema>

export const agentAuditReportSchema = z
  .object({
    sessionId: z.string().min(1).nullable(),
    runId: z.string().min(1).nullable(),
    totalEvents: z.number().int().nonnegative(),
    guardrailBlocks: z.number().int().nonnegative(),
    toolCalls: z.number().int().nonnegative(),
    blockedTools: z.number().int().nonnegative(),
    approvals: agentApprovalCountsSchema,
    errors: z.number().int().nonnegative(),
    finalBudget: agentBudgetSnapshotSchema.nullable(),
    anomalies: z.array(agentAuditAnomalySchema)
  })
  .strict()

export type AgentAuditReport = z.infer<typeof agentAuditReportSchema>

export const agentGuardrailSummarySchema = z
  .object({
    totalBlocks: z.number().int().nonnegative(),
    byLayer: z
      .object({
        input: z.number().int().nonnegative(),
        output: z.number().int().nonnegative(),
        tool: z.number().int().nonnegative(),
        policy: z.number().int().nonnegative()
      })
      .strict(),
    approvals: agentApprovalCountsSchema,
    toolBlockRate: z.number().min(0).max(1).nullable()
  })
  .strict()

export type AgentGuardrailSummary = z.infer<typeof agentGuardrailSummarySchema>

export const agentToolUsageSchema = z
  .object({
    tool: z.string().min(1),
    total: z.number().int().nonnegative(),
    blocked: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative()
  })
  .strict()

export type AgentToolUsage = z.infer<typeof agentToolUsageSchema>

export const agentToolSummarySchema = z
  .object({
    total: z.number().int().nonnegative(),
    blocked: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    byTool: z.array(agentToolUsageSchema)
  })
  .strict()

export type AgentToolSummary = z.infer<typeof agentToolSummarySchema>

/** 监控快照只携带最近的动作条目，完整历史由回放接口返回。 */
export const AGENT_MONITOR_RECENT_LIMIT = 30

export const agentRunMonitorSnapshotSchema = z
  .object({
    run: agentRunAuditSummarySchema,
    budget: agentBudgetSnapshotSchema,
    guardrails: agentGuardrailSummarySchema,
    tools: agentToolSummarySchema,
    anomalies: z.array(agentAuditAnomalySchema),
    recent: z.array(agentActionLogEntrySchema),
    lastSeq: z.number().int().nonnegative()
  })
  .strict()

export type AgentRunMonitorSnapshot = z.infer<typeof agentRunMonitorSnapshotSchema>

export const agentRunReplayBundleSchema = z
  .object({
    run: agentRunAuditSummarySchema,
    integrity: agentIntegritySchema,
    actionLog: z.array(agentActionLogEntrySchema),
    timeline: z.array(agentReplayEntrySchema),
    report: agentAuditReportSchema
  })
  .strict()

export type AgentRunReplayBundle = z.infer<typeof agentRunReplayBundleSchema>

export const agentSessionReplayBundleSchema = z
  .object({
    sessionId: z.string().min(1),
    runs: z.array(agentRunReplayBundleSchema),
    report: agentAuditReportSchema
  })
  .strict()

export type AgentSessionReplayBundle = z.infer<typeof agentSessionReplayBundleSchema>

export const AGENT_AUDIT_RUN_DEFAULT_LIMIT = 50
export const AGENT_AUDIT_RUN_MAX_LIMIT = 200

export const agentAuditRunListSchema = z
  .object({
    items: z.array(agentRunAuditSummarySchema)
  })
  .strict()

export type AgentAuditRunList = z.infer<typeof agentAuditRunListSchema>
