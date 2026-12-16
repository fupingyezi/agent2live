import type {
  AgentOutput,
  AgentRunStatus,
  AgentSessionImage,
  AgentSessionMemory,
  AgentSessionState,
  CreateAgentRunRequest,
  SkillStatus
} from '@agent2live/contracts'
import type { PreparedToolCall } from '../tools/registry'
import type { PersistedAgentEvent } from './events'
import type { AgentMessage } from './messages'
import type { SnapshotRef } from './runtime'

/**
 * 创建请求可附带 scope 文档在发起时的内容 hash；省略表示该 run 没有可重验的基底。
 * 传入 sessionId 时运行归入既有会话并继承其已完成历史；省略则新建会话。
 * 传入 causedByRunId 时记录重试因果，目标 run 必须已经终态。
 */
export type CreateRunInput = CreateAgentRunRequest & {
  baseHashes?: Record<string, string>
  sessionId?: string
  causedByRunId?: string
}

/** Session 是可复用的聊天身份；消息由 durable 事件投影，不复制进界面状态。 */
export interface AgentSessionRecord {
  id: string
  surface: string | null
  scope: { kind: string; id: string } | null
  title: string
  titleSource: 'auto' | 'manual'
  state: AgentSessionState
  rowVersion: number
  createdAt: number
  updatedAt: number
  archivedAt: number | null
}

export interface NewAgentSessionRecord {
  id: string
  surface: string
  scope: { kind: string; id: string }
  title: string
  titleSource: 'auto' | 'manual'
  state: AgentSessionState
  createdAt: number
}

export interface AgentSessionListFilter {
  surface: string
  scope: { kind: string; id: string }
  includeArchived: boolean
  limit: number
  cursor?: string
}

export interface AgentSessionSummary {
  id: string
  surface: string
  scope: { kind: string; id: string }
  title: string
  titleSource: 'auto' | 'manual'
  hasDraft: boolean
  activeRunId: string | null
  lastRunStatus: AgentRunStatus | null
  createdAt: number
  updatedAt: number
  archivedAt: number | null
}

/**
 * worker 租约：同一 run 同一时刻只允许一个进程推进。租约到期后其它进程可以接管；
 * 续约与释放都要求 owner 匹配，旧持有者因此无法覆盖或清掉新持有者的租约。
 */
export interface LeaseStore {
  /** 仅在没有存活租约或持有者就是本 owner 时成功；条件更新保证并发争抢只有一个赢家。 */
  acquireLease(runId: string, ownerId: string, expiresAt: number): Promise<boolean>
  renewLease(runId: string, ownerId: string, expiresAt: number): Promise<boolean>
  /** 只在 owner 匹配时清空，避免迟到的释放把已转交给新持有者的租约抹掉。 */
  releaseLease(runId: string, ownerId: string): Promise<void>
}

export interface AgentRunRecord {
  id: string
  sessionId: string
  parentRunId: string | null
  /** 父 run 的会话标识；根 run 为 null，子 run 借此归入发起编排的会话。 */
  parentSessionId: string | null
  /** 该 run 由哪次运行触发（例如对失败 run 的重试）；无因果时为 null。 */
  causedByRunId: string | null
  /** 根 run 为 0，子 run 为父 run 的 depth 加一；深度上限由派发校验约束。 */
  depth: number
  /** 该 run 所属的编排工作流名；未参与编排的 run 省略或为 null。 */
  workflowName?: string | null
  definitionId: string
  definitionVersion: string
  scope: { kind: string; id: string }
  status: AgentRunStatus
  inputHash: string
  context: unknown
  baseHashes: Record<string, string>
  /** 大对象快照的存储地址；null 表示上下文内联在 run 行里。 */
  snapshotRef?: SnapshotRef | null
  provider: { connectionId: string; modelId: string } | null
  output: AgentOutput | null
  errorCode: string | null
  createdAt: number
  finishedAt: number | null
  /** 当前持有该 run 的 worker 标识；没有租约时省略或为 null。 */
  leaseOwner?: string | null
  /** 租约到期时间（epoch ms）；到期后其它 worker 可以接管。 */
  leaseExpiresAt?: number | null
}

export interface NewAgentRunRecord {
  id: string
  sessionId: string
  parentRunId: string | null
  parentSessionId: string | null
  /** 触发该 run 的已终态 run；省略或 null 表示没有因果前置。 */
  causedByRunId?: string | null
  depth: number
  workflowName?: string | null
  definitionId: string
  definitionVersion: string
  scope: { kind: string; id: string }
  inputHash: string
  context: unknown
  baseHashes: Record<string, string>
  /** 快照已写入 artifact store 时只保存引用；省略或 null 时上下文内联在 run 行里。 */
  snapshotRef?: SnapshotRef | null
  provider: { connectionId: string; modelId: string } | null
  idempotencyKey: string
  createdAt: number
}

export interface ToolCallRecord {
  id: string
  runId: string
  toolId: string
  toolVersion: string
  callId: string
  inputHash: string
  outputHash: string | null
  status: 'prepared' | 'pending_approval' | 'started' | 'succeeded' | 'failed' | 'denied'
  errorCode: string | null
  policyRule: string | null
  startedAt: number
  finishedAt: number | null
}

export interface ToolInvocationRecorder {
  /** 创建状态为 prepared 的调用记录，返回 toolCallRecordId（审批请求引用它）。 */
  begin(
    record: Omit<ToolCallRecord, 'id' | 'outputHash' | 'status' | 'errorCode' | 'finishedAt'>
  ): Promise<string>
  /** 状态推进：pending_approval → started → succeeded/failed/denied；不覆盖终态。 */
  mark(
    id: string,
    status: 'pending_approval' | 'started' | 'succeeded' | 'failed' | 'denied',
    patch?: { outputHash?: string | null; errorCode?: string | null; finishedAt?: number }
  ): Promise<void>
  /** 记录“已解析但被策略拒绝”的调用：单行终态 denied，含 policyRule，不进入执行生命周期。 */
  recordDenied(
    prepared: PreparedToolCall,
    input: { rule: string; errorCode: string; callId: string }
  ): Promise<void>
}

/**
 * 待决或已决的审批行。toolCallId 是 provider 调用 id，proof 绑定它以便重启后仍能校验；
 * 三类 hash 在请求时由服务端计算落库，客户端与模型都不参与。
 */
export interface PendingApproval {
  id: string
  runId: string
  toolCallRecordId: string
  toolId: string
  toolCallId: string
  status: 'pending' | 'approved' | 'denied' | 'expired'
  requiresProof: boolean
  inputHash: string | null
  stateHash: string | null
  contentHash: string | null
  createdAt: number
  resolvedAt: number | null
}

/** 一次性审批证明：绑定审批行铸造时的 toolCall 与 state/content hash。 */
export interface ApprovalProofRecord {
  id: string
  approvalId: string
  toolCallId: string
  stateHash: string
  contentHash: string
  status: 'minted' | 'consumed' | 'expired'
  createdAt: number
  expiresAt: number
  consumedAt: number | null
}

/** proof 消费时必须与铸造时完全一致的绑定字段。 */
export interface ApprovalProofBindings {
  toolCallId: string
  stateHash: string
  contentHash: string
}

/**
 * 审批落定结果：条件更新只接受 pending 行，非 pending 时带回当前状态，
 * 调用方据此区分“已处理”与“已过期”，缺失行返回 null 状态。
 */
export type ApprovalResolution =
  | { kind: 'resolved' }
  | { kind: 'not_pending'; status: PendingApproval['status'] | null }

/** 子结果相对同一定义已产出内容的新颖程度；not_applicable 用于无需去重的结果。 */
export type ChildResultNovelty = 'new' | 'duplicate' | 'not_applicable'

/** 子 run 交给编排者的结构化结果；hash 缺失表示该结果不参与去重比较。 */
export interface AgentChildResultRecord {
  id: string
  workflowRunId: string
  childRunId: string
  definitionId: string
  resultSchema: string
  resultHash: string | null
  payload: unknown
  novelty: ChildResultNovelty
  createdAt: number
}

/**
 * 一次运行实际加载的 Skill 快照。hash 由加载器按清单与声明文件计算，
 * 绑定行随 run 创建写入，后续内容变更只能体现为新版本或重审状态。
 */
export interface AgentSkillBindingRecord {
  id: string
  runId: string
  skillId: string
  skillVersion: string
  skillHash: string
  status: SkillStatus
  createdAt: number
}

/** 运行中接受的转向或补充上下文；queued 后即使进程重启也必须可领取。 */
export interface AgentRunInputRecord {
  id: string
  runId: string
  kind: 'steer' | 'inject'
  text: string
  createdAt: number
}

export interface AgentRunStore extends LeaseStore {
  /** 按 surface 与 scope 原子创建或取回唯一 Session。 */
  ensureSession(record: NewAgentSessionRecord): Promise<{
    session: AgentSessionRecord
    created: boolean
  }>
  createSession?(
    record: NewAgentSessionRecord,
    creationKey: string
  ): Promise<{ session: AgentSessionRecord; created: boolean }>
  listSessions?(filter: AgentSessionListFilter): Promise<AgentSessionSummary[]>
  /** 整体替换界面状态；只在预期版本匹配时推进 rowVersion。 */
  updateSession(
    id: string,
    expectedRowVersion: number,
    state: AgentSessionState,
    title?: string
  ): Promise<AgentSessionRecord>
  archiveSession?(id: string, expectedRowVersion: number): Promise<void>
  getSessionMemory(sessionId: string): Promise<AgentSessionMemory | null>
  commitSessionMemory(memory: AgentSessionMemory, expectedSourceHash: string): Promise<AgentSessionMemory>
  recordSessionImages(images: readonly AgentSessionImage[]): Promise<void>
  listSessionImages(sessionId: string): Promise<AgentSessionImage[]>
  getSessionMemoryFailureCount(sessionId: string): Promise<number>
  recordSessionMemoryFailure(sessionId: string, failureCount: number): Promise<void>
  createRun(record: NewAgentRunRecord): Promise<AgentRunRecord>
  getRun(id: string): Promise<AgentRunRecord | null>
  findByIdempotencyKey(key: string): Promise<AgentRunRecord | null>
  /** 会话是否存在；调用方在归入既有会话前先确认，不自动补建。 */
  getSession(sessionId: string): Promise<AgentSessionRecord | null>
  /** 会话内全部 run，按 created_at、id 升序；历史筛选由调用方按状态与深度完成。 */
  listSessionRuns(sessionId: string): Promise<AgentRunRecord[]>
  /** 会话内根 run 的全部 durable 事件，按到达顺序（rowid）返回，可跨 run 交错。 */
  listSessionEvents(sessionId: string): Promise<PersistedAgentEvent[]>
  updateRun(
    id: string,
    patch: {
      status?: AgentRunStatus
      output?: AgentOutput | null
      errorCode?: string | null
      finishedAt?: number | null
    }
  ): Promise<void>
  appendEvent(event: PersistedAgentEvent): Promise<void>
  readEvents(runId: string, afterSeq: number): Promise<PersistedAgentEvent[]>
  /** 按 callId 定位本 run 已持久化的工具结果；存储不支持索引时省略，由调用方退回事件扫描。 */
  findToolResult?(runId: string, callId: string): Promise<unknown | null>
  appendMessage(runId: string, message: { role: AgentMessage['role']; content: unknown }): Promise<void>
  listMessages(runId: string): Promise<Array<{ role: AgentMessage['role']; content: unknown }>>
  recordToolCall(record: ToolCallRecord): Promise<void>
  updateToolCallStatus(
    id: string,
    status: ToolCallRecord['status'],
    patch?: { outputHash?: string | null; errorCode?: string | null; finishedAt?: number }
  ): Promise<void>
  recordDeniedToolCall(record: ToolCallRecord): Promise<void>
  /** 按开始时间列出 run 的工具调用行；恢复挂起提问时据此定位原调用的审计记录。 */
  listToolCalls(runId: string): Promise<ToolCallRecord[]>
  createApproval(record: PendingApproval): Promise<void>
  getApproval(id: string): Promise<PendingApproval | null>
  /**
   * 单事务落定审批：仅在行仍为 pending 时写入决定，批准时同事务插入 proof。
   * 已决或已过期的行不被覆盖，调用方按返回状态映射错误而不是重试覆盖。
   */
  resolveApprovalWithProof(
    id: string,
    decision: 'approved' | 'denied',
    proof: ApprovalProofRecord | null
  ): Promise<ApprovalResolution>
  resolveApproval(id: string, decision: 'approved' | 'denied' | 'expired'): Promise<void>
  expireApproval(id: string): Promise<void>
  findPendingApproval(runId: string): Promise<PendingApproval | null>
  createApprovalProof(record: ApprovalProofRecord): Promise<void>
  findApprovalProof(id: string): Promise<ApprovalProofRecord | null>
  /** 按审批行查已铸造证明：事务保证每个审批最多一条，用于超时/中断后对账。 */
  findApprovalProofByApproval(approvalId: string): Promise<ApprovalProofRecord | null>
  consumeApprovalProof(id: string, bindings: ApprovalProofBindings): Promise<void>
  /** 按创建顺序列出直接子 run；只展开一层，后代由各自父 run 继续展开。 */
  listChildRuns(parentRunId: string): Promise<AgentRunRecord[]>
  appendChildResult(record: AgentChildResultRecord): Promise<void>
  /** 按创建顺序列出某个编排 run 收到的全部子结果。 */
  listChildResults(workflowRunId: string): Promise<AgentChildResultRecord[]>
  /** 记录 run 启动时实际加载的 Skill 版本；内容 hash 来自加载器，不在此重新计算。 */
  recordSkillBinding(record: AgentSkillBindingRecord): Promise<void>
  /** 按创建顺序列出 run 的 Skill 绑定；同一时刻写入的行由 id 兜底排序。 */
  listSkillBindings(runId: string): Promise<AgentSkillBindingRecord[]>
  /** 持久化运行中输入；实现方同时负责有界容量与终态拒绝。 */
  enqueueRunInput?(record: AgentRunInputRecord): Promise<void>
  /** 原子领取全部排队输入，返回后这些行不再被其它循环重复领取。 */
  claimRunInputs?(runId: string): Promise<AgentRunInputRecord[]>
  /** 消息事件落库后确认输入已消费；崩溃恢复可据此避免重复交付。 */
  consumeRunInputs?(runId: string, inputIds: readonly string[]): Promise<void>
  /** 当前 queued 数量，用于有界队列的诊断和测试。 */
  countQueuedRunInputs?(runId: string): Promise<number>
}
