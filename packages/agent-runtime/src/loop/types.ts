import type { AgentOutput } from '@agent2live/contracts'
import type { AgentChunkBody } from '../events/chunks'
import type { AgentMessage, ProviderToolCall } from './messages'
import type { RecoveredToolExposure } from '../tools/exposure'
import type { AgentProviderCapabilities, AgentProviderGateway } from '../ports/provider'
import type { Clock, MediaResolver } from '../ports/runtime'
import type { ContextSection } from '../context/types'
import type { NonPipelineAgentDefinition } from '../agent/definitions'
import type { PermissionCapability, PermissionDecision } from '@agent2live/contracts'
import type { PolicyEngine } from '../policy/types'
import type { ToolInvocationRecorder } from '../ports/store'
import type { ContextAssembler } from '../context/manager'
import { DEFAULT_CONTEXT_BUDGET_TOKENS } from '../context/tokens'
import type { ChunkEmitter } from '../events/emitter'
import type { ApprovalGate } from '../interaction/approval'
import type { CompiledOutputContract } from '../output/contract'
import type { ToolRegistry } from '../tools/registry'
import type { RunBudget } from './step-budget'

/** 步骤边界从交互收件箱拉取转向与补充上下文；消费失败不回滚已拉取输入。 */
export interface StepInbox {
  claim():
    | { steers: string[]; injected: string[]; inputIds?: string[] }
    | Promise<{ steers: string[]; injected: string[]; inputIds?: string[] }>
  consume?(inputIds: readonly string[]): void | Promise<void>
}

/** 一次循环的终态；unknown_outcome 表示副作用结果不可判定，恢复时不能直接重放。 */
export type LoopOutcome =
  | { status: 'completed'; output: AgentOutput | null }
  | { status: 'failed'; code: string }
  | { status: 'unknown_outcome'; code: string }
  | { status: 'cancelled' }

/** 完成守卫的判定结果：拒绝时携带稳定错误码，降级时携带导致降级的子 run 列表。 */
export type CompletionGuardResult =
  | { ok: true; degradedBy?: string[] }
  | { ok: false; code: string; details?: unknown }

/** 单次 runLoop 的全部宿主依赖与冻结输入；测试可替换 assemble/registry/gateway 观察循环契约。 */
export interface AgentState {
  sessionId?: string
  runId: string
  /** run 创建时固定的资源作用域；工具解析出的根 scope 必须与它一致。 */
  scope: { kind: string; id: string }
  definition: NonPipelineAgentDefinition
  snapshot: unknown
  registry: ToolRegistry
  gateway: AgentProviderGateway
  provider: { connectionId: string; modelId: string } | null
  emitter: ChunkEmitter
  inbox: StepInbox
  clock: Clock
  media: MediaResolver
  budget: RunBudget
  signal: AbortSignal
  baseHashes: Record<string, string>
  invocations: ToolInvocationRecorder
  policy: PolicyEngine
  /** 宿主按能力读取当前权限策略；缺省时不启用 capability 判定。 */
  permissionResolver?: (capability: PermissionCapability) => PermissionDecision
  approvalGate?: ApprovalGate
  /** 子 run 的最终输出是 child result；只有 depth 0 的 run 输出 proposal。 */
  isChild: boolean
  /** 最终输出前的完成守卫；拒绝时不发 proposal 也不返回输出。 */
  completionGuard?: () => Promise<CompletionGuardResult>
  /** 已解析的单次输入上下文预算；由宿主按模型窗口与定义上限解析后传入。 */
  messageBudgetTokens?: number
  /** 宿主按冻结上下文解析的用户可见输入正文；写入首条输入事件时固化进 payload。 */
  sessionUserText?: string | null
  /** 宿主已解析的模型能力；提供后循环不再重复请求 gateway.capabilities。 */
  capabilities?: AgentProviderCapabilities | null
  /** 恢复时从持久事件重建的历史；新 run 为空，循环从它继续累积。 */
  initialHistory?: AgentMessage[]
  initialToolExposure?: RecoveredToolExposure
  onToolResult?: (call: ProviderToolCall, result: unknown) => void
  /** 恢复时从事件重建的 assistant.message seq → 消息映射，供压缩定位。 */
  initialAssistantSeqs?: ReadonlyMap<number, AgentMessage>
  /** 会话前缀条数：步骤边界压缩只折叠本 run 追加的历史，前缀永远保持原样。 */
  historyBaseLength?: number
  /** 本 run 已持久化的工具结果 seq；恢复后旧结果仍参与同一份最近窗口。 */
  initialToolResultSeqs?: ReadonlyMap<string, number>
  /** 检查点记录的快照引用 hash；null 表示上下文内联在 run 行里。 */
  snapshotRefHash?: string | null
  /** 本 run 追加的消息到来源事件 seq 的映射；摘要压缩据此记录源消息定位。 */
  messageEventSeq?: WeakMap<AgentMessage, number>
  /** 绑定 Skill 的指令摘要；每步装配都原样附加，本身不参与预算截断。 */
  skillSections?: ContextSection[]
  /** 绑定 Skill 后实际可调用的工具集；Skill 只能收窄定义白名单。 */
  allowedTools?: readonly string[]
  /** 本次定义的结构化输出契约；由 harness 从 outputSchema 预先编译。 */
  outputContract?: CompiledOutputContract
  assemble: ContextAssembler
}

/** 已解析的上下文预算优先；未由宿主传入时按定义与默认值兜底。 */
export function messageBudgetOf(input: AgentState): number {
  return (
    input.messageBudgetTokens ?? input.definition.limits.contextBudgetTokens ?? DEFAULT_CONTEXT_BUDGET_TOKENS
  )
}

export function cancelled(signal: AbortSignal): boolean {
  return signal.aborted
}

/**
 * 步骤边界快照：stepIndex 是边界之后将要执行的步骤序号，链位置、投影版本与输入基底一并固化。
 * id 由边界序号与链尾 seq 组成，同一 run 内不会重复且无需额外发号。
 */
export function checkpointBody(input: AgentState, stepIndex: number): AgentChunkBody {
  const state = input.emitter.state()
  const projection = input.definition.projection
  return {
    kind: 'checkpoint',
    checkpointId: `cp_${stepIndex}_${state.lastSeq}`,
    stepIndex,
    lastSeq: state.lastSeq,
    lastHash: state.lastHash,
    projection: projection ? { id: projection.id, version: projection.version } : null,
    baseHashes: input.baseHashes,
    budget: input.budget.snapshot(),
    snapshotRefHash: input.snapshotRefHash ?? null
  }
}
