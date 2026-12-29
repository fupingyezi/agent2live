import type { ContextAccounting } from '../context/types'
import type { ToolIdentity } from '../tools/search'
import type { AgentOperation } from '../operations/model'
import type { LoadedSkill, SkillRejectionReason } from '../skills/types'
import type { ContextTruncation } from '../context/types'
import type { AgentUsage, ProviderResponseFormat, ProviderToolCall } from '../loop/messages'
import type { AgentOutputIssue } from '../output/types'

/** 子 run 的终态；pipeline 子结果与阶段摘要共用，pending 不属于终态。 */
export type AgentChildTerminalStatus = 'completed' | 'failed' | 'cancelled' | 'unknown_outcome'

/** pipeline.stage.completed 中单个子 run 的终态摘要，不携带载荷本体。 */
export interface PipelineStageCompletedChild {
  slotId: string
  childRunId: string
  definitionId: string
  definitionVersion: string
  status: AgentChildTerminalStatus
  resultHash: string | null
  errorCode: string | null
}

/** 预算耗尽的触发维度：单 run token 与共享账本。 */
export const AGENT_BUDGET_REASONS = ['tokens', 'rollout_budget'] as const

export type AgentBudgetReason = (typeof AGENT_BUDGET_REASONS)[number]

/** 共享账本在事件里的只读快照：已用与 token 限额，供告警/耗尽事件溯源。 */
export interface BudgetLedgerSnapshot {
  usedTokens: number
  limitTokens: number | null
}

/** 阶段子 run 终态聚合，派生自 children，用于观测与 UI 判断部分失败。 */
export interface PipelineChildrenSummary {
  completed: number
  failed: number
  cancelled: number
  unknownOutcome: number
}

/** 步骤边界的累计消耗：检查点携带它，恢复从最近一条继续而不是重新计数。 */
export interface CheckpointBudget {
  steps: number
  toolCalls: number
  inputTokens: number
  outputTokens: number
  /** 累计缓存命中输入 token；旧记录缺省按 0。 */
  cachedInputTokens?: number
  /** 连续自动压缩失败次数；达到上限后停止再次压缩。 */
  consecutiveCompactionFailures?: number
}

export type AgentChunkBody =
  | { kind: 'message.delta'; text: string; stepIndex?: number }
  | { kind: 'status'; phase: string; stepIndex?: number }
  | { kind: 'tool.call.requested'; call: ProviderToolCall }
  | { kind: 'tool.call.prepared'; callId: string; inputHash: string; schemaHash: string }
  | {
      kind: 'tool.call.decided'
      callId: string
      outcome: 'allow' | 'require_approval' | 'deny'
      rule: string
    }
  | { kind: 'tool.call.started'; callId: string }
  | { kind: 'tool.call.completed'; callId: string }
  | { kind: 'tool.result'; callId: string; result: unknown }
  | { kind: 'reasoning.delta'; text: string; stepIndex: number }
  | { kind: 'operation.started'; operation: AgentOperation }
  | { kind: 'operation.updated'; operation: AgentOperation }
  | { kind: 'operation.finished'; operation: AgentOperation }
  | {
      kind: 'user.message'
      message: { text: string; images: Array<{ assetId: string; mimeType: string; hash: string }> }
      source: 'input' | 'steer' | 'inject' | 'repair' | 'tool'
      contextHash: string
      /** 当前完整授权目录只在第一步持久化，后续请求保留实际装入名称。 */
      toolCatalog?: ToolIdentity[]
      toolNames?: string[]
      contextAccounting?: ContextAccounting & {
        inputBudget: number
        visibleTools: number
        deferredTools: number
      }
      /** 写入时固化的用户可见输入正文；会话投影只读该字段，不再回查宿主上下文。 */
      userText?: string
      /** true 表示这条消息携带本步装配上下文，下一条 user 消息会替换它。 */
      contextOnly?: boolean
      /** 旧装配消息在下一次请求时保留的用户增量；为空则整条消息退出历史。 */
      retainedText?: string
      /** 持久 inbox 中被这条消息消费的输入；用于崩溃后对账去重。 */
      inputIds?: string[]
      /** 本步消费的用户转向原文；会话投影据此还原用户在运行中发送的转向。 */
      steers?: string[]
      /** 本步消费的补充上下文原文；与转向同时存在时两份原文都保留。 */
      injected?: string[]
    }
  | {
      kind: 'assistant.message'
      text: string
      /** 产生这条回复的模型步号；与 live delta 的 stepIndex 对应。 */
      stepIndex?: number
      toolCalls: ProviderToolCall[]
      requestHash: string
      toolSchemaHash: string
      request: {
        connectionId: string
        modelId: string
        maxTokens: number
        responseFormat: ProviderResponseFormat | null
        systemHash: string
        systemPromptVersion?: string
        contextHash: string
        outputContractHash?: string
        toolNames?: string[]
        toolCatalogHash?: string
      }
    }
  | {
      kind: 'output.rejected'
      schemaHash: string
      attempt: number
      issues: AgentOutputIssue[]
    }
  | { kind: 'proposal'; proposalSchema: string; proposalHash: string; payload: unknown }
  | {
      kind: 'child.result'
      resultSchema: string
      resultHash: string
      payload: unknown
    }
  /** 子任务结算的会话可见消息：写入时固化文本与归属，只进父会话 history、不进模型历史。 */
  | {
      kind: 'child.settled'
      slotId: string
      childRunId: string
      status: AgentChildTerminalStatus
      /** 写入时渲染好的用户可见文本，读侧不再推断。 */
      text: string
      resultHash: string | null
      errorCode: string | null
    }
  | {
      kind: 'checkpoint'
      checkpointId: string
      stepIndex: number
      lastSeq: number
      lastHash: string | null
      projection: { id: string; version: string } | null
      baseHashes: Record<string, string>
      /** 边界处已累计的预算计数；恢复用它继续推进，不把累计用量归零。 */
      budget: CheckpointBudget
      /** 本边界模型实际读取的快照引用 hash；null 表示上下文内联在 run 行里。 */
      snapshotRefHash: string | null
    }
  | {
      kind: 'session.compacted'
      sessionId: string
      sourceHash: string
      throughRunId: string
      summaryRunId: null
      tokenCount: number
      inputTokens: number | null
      outputTokens: number | null
    }
  | { kind: 'pipeline.stage.started'; stageId: string }
  | {
      kind: 'pipeline.stage.completed'
      stageId: string
      status: 'completed' | 'failed' | 'cancelled'
      children: PipelineStageCompletedChild[]
      /** 子结果聚合；写入时与 children 一同固化，旧事件缺失时读取端按 children 推导。 */
      childrenSummary: PipelineChildrenSummary
    }
  | { kind: 'usage'; usage: AgentUsage; estimatedInputTokens?: number }
  | {
      kind: 'budget.warning'
      reason: AgentBudgetReason
      remainingTokens: number | null
      scope?: 'run' | 'rollout'
      ledger?: BudgetLedgerSnapshot
    }
  | {
      kind: 'budget.exhausted'
      reason: AgentBudgetReason
      usage: CheckpointBudget
      scope?: 'run' | 'rollout'
      ledger?: BudgetLedgerSnapshot
    }
  | { kind: 'context.truncated'; sections: ContextTruncation[] }
  | {
      kind: 'context.compacted'
      fromSeq: number
      toSeq: number
      replacedToolResults: number
      // 被折叠的工具结果 callId：重放按 id 定向替换，不依赖区间内的位置猜内容。
      replacedCallIds: string[]
    }
  | {
      kind: 'context.assistant_compacted'
      /** 被折叠的 assistant.message 事件 seq；按持久链定位消息。 */
      replacedAssistantSeqs: number[]
      freedTokens: number
    }
  | {
      kind: 'context.summarized'
      fromSeq: number
      toSeq: number
      /** 被替换消息条目的规范化 hash，重放据此核对源消息未被改写。 */
      sourceHash: string
      summary: string
      messageSummaries: Array<{ role: 'user' | 'assistant' | 'tool'; summary: string }>
      /** 被替换消息的持久 seq、角色与内容 hash，按历史顺序排列。 */
      replaced: Array<{ seq: number; role: 'user' | 'assistant' | 'tool'; hash: string }>
      /** 本次摘要调用的 provider usage；旧事件缺失兼容。 */
      usage?: AgentUsage
    }
  | {
      kind: 'skill.loaded'
      skills: Array<{ id: string; version: string; hash: string; status: LoadedSkill['status'] }>
      // detail 只携带定位信息（如两侧 hash），用于从事件核对漂移原因。
      rejected: Array<{ id: string; version: string; reason: SkillRejectionReason; detail?: string }>
      // 未在清单声明的文件只记录路径，用于事后核对内容是否被忽略；不包含正文。
      ignored: Array<{ id: string; version: string; path: string }>
    }
  /** Provider 可重试失败后的等待记录；同一 step 内可出现多条。 */
  | {
      kind: 'api.retry'
      code: string
      /** 第几次重试，从 1 起。 */
      attempt: number
      /** 额外尝试次数；本 step 的总请求数为 maxRetries + 1。 */
      maxRetries: number
      delayMs: number
      retryAfterMs: number | null
      stepIndex: number
    }
  | { kind: 'error'; code: string; retryable: boolean; details?: unknown }

export type AgentChunk = AgentChunkBody & { runId: string; seq: number }

/** 每种 chunk 是否持久化的全量映射：新增 kind 未归类时编译失败，避免静默按临时事件丢弃。 */
const DURABLE_BY_KIND: { readonly [K in AgentChunkBody['kind']]: boolean } = {
  'message.delta': false,
  status: false,
  'tool.call.requested': true,
  'tool.call.prepared': true,
  'tool.call.decided': true,
  'tool.call.started': true,
  'tool.call.completed': true,
  'tool.result': true,
  'reasoning.delta': false,
  'operation.started': true,
  'operation.updated': true,
  'operation.finished': true,
  'user.message': true,
  'assistant.message': true,
  'output.rejected': true,
  proposal: true,
  'child.result': true,
  'child.settled': true,
  checkpoint: true,
  usage: true,
  'budget.warning': true,
  'budget.exhausted': true,
  'context.truncated': true,
  'context.compacted': true,
  'context.assistant_compacted': true,
  'context.summarized': true,
  'skill.loaded': true,
  'api.retry': true,
  'pipeline.stage.started': true,
  'pipeline.stage.completed': true,
  'session.compacted': true,
  error: true
}

export function isDurableChunk(kind: AgentChunkBody['kind']): boolean {
  return DURABLE_BY_KIND[kind]
}
