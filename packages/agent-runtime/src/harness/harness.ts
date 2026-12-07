import {
  SESSION_MEMORY_LIMITS,
  agentSessionSummaryOutputSchema,
  emptyAgentSessionState,
  externalRunSummarySchema,
  hashCanonical,
  isTerminalRunStatus,
  type AgentAskUserAnswers,
  type AgentOutput,
  type AgentRunStatus,
  type AgentSessionImage,
  type AgentSessionMemory,
  type AgentSessionMessage,
  type AgentSessionState
} from '@agent2live/contracts'
import {
  AgentRuntimeError,
  canTransition,
  validateAgentDefinition,
  type AgentBaseVerifier,
  type AgentDefinition,
  type AgentEventBus,
  type AgentMessage,
  type AgentProviderGateway,
  type AgentRunRecord,
  type AgentRunStore,
  type AgentSessionRecord,
  type AgentSessionListFilter,
  type AgentSessionSummary,
  type AgentSkillBindingRecord,
  type AgentStreamItem,
  type ArtifactStore,
  type Clock,
  type ContextSection,
  type CreateRunInput,
  type EventSink,
  type IdGenerator,
  type LiveAgentEvent,
  type MediaResolver,
  type PendingApproval,
  type PersistedAgentEvent,
  type SnapshotProvider,
  type ToolInvocationRecorder
} from '../contracts'
import { createBudgetLedger, type BudgetLedger } from '../budget/ledger'
import { assembleContext } from '../context/assembler'
import {
  DEFAULT_CONTEXT_BUDGET_TOKENS,
  MEDIA_TOKEN_ESTIMATE,
  SESSION_COMPACT_RATIO,
  SESSION_TAIL_RATIO,
  estimateHistoryTokens,
  estimateTokens
} from '../context/tokens'
import { createChunkEmitter, type ChunkEmitter } from '../events/emitter'
import type { ExternalAgentRegistry } from '../external/adapter'
import {
  askUserInputSchema,
  createAskUserTool,
  type AskUserInput,
  type UserAnswers
} from '../interaction/ask-user'
import type { ApprovalGate } from '../interaction/approval'
import { createRunInbox, type RunInbox } from '../interaction/inbox'
import { createRunBudget, runLoop, type CompletionGuardResult, type LoopOutcome } from '../loop/engine'
import { compileOutputContract } from '../output/contract'
import {
  createDispatchTool,
  createDispatchTracker,
  type ChildRunFactory,
  type ChildRunRequest,
  type ChildRunResult,
  type ChildRunStatus
} from '../orchestration/tool'
import { createDefaultPolicyEngine } from '../policy/engine'
import {
  materializeSessionHistory,
  rebuildHistory,
  verifyEventChain,
  verifyReplay,
  verifySystemPolicy
} from '../replay/rebuild'
import { createSkillRuntime, type SkillRuntime } from '../skills/runtime'
import { createSkillReadInstructionsTool, createSkillReadReferenceTool } from '../skills/tool'
import type {
  LoadedSkill,
  SkillApprovalRecord,
  SkillLoadResult,
  SkillRejection,
  SkillStore
} from '../skills/types'
import { createArtifactReadTool } from '../tools/artifact'
import { createToolResultReadTool } from '../tools/tool-result'
import type { AgentToolGateway } from '../tools/definition'
import { createToolRegistry, type ToolRegistry } from '../tools/registry'
import { createStoreApprovalGate, withApprovalLifecycle, DEFAULT_APPROVAL_TIMEOUT_MS } from './approval-gate'
import { createToolInvocationRecorder } from './invocation-recorder'
import {
  checkpointBaseHashes,
  recoverLastCheckpoint,
  resolveHistoryMedia,
  toolResultSeqsOf
} from './replay-support'
import { isReplayableModelRun, isSessionPrefixRun } from './session'
import { selectSessionImages } from './session-images'
import { buildSessionWindow, projectSessionMemory, type SessionMemoryProjection } from './session-memory'
import { projectSessionMessages } from './session-messages'
import { loadLoopSnapshot, resolveRunSnapshot } from './snapshot'
import { pause } from './timing'

/** 存储型审批门仍从门面模块导出，宿主与测试的装配路径保持不变。 */
export { createStoreApprovalGate } from './approval-gate'
export type { StoreApprovalGate } from './approval-gate'

/** 无事件总线时的终态轮询间隔：只在宿主未提供 eventBus 的嵌入场景生效。 */
const TERMINAL_POLL_MS = 250

/** 持久事件兜底轮询间隔；总线通知负责进程内唤醒，跨进程写入靠这一低频轮询补齐。 */
const SUBSCRIBE_FALLBACK_MS = 500

/** 能产生工具结果的 run 都可取回被压缩的原文；纯提示词 run 不暴露该工具。 */
const TOOL_RESULT_READ_TOOL_ID = 'agent.tool_result.read'

export { SESSION_COMPACT_RATIO }

const SESSION_COMPACT_FAILURE_LIMIT = 3

export const AGENT_SESSION_COMPACT_DEFINITION_ID = 'agent.session.compact'

export const AGENT_SESSION_COMPACT_DEFINITION_VERSION = '1.0.0'

/** 租约有效期：持有者失联后，其它 worker 需要等过这个窗口才能接管同一个 run。 */
export const LEASE_TTL_MS = 60_000

/** 续约间隔：TTL 的三分之一，允许连续两次续约失败仍在过期前收敛。 */
export const LEASE_HEARTBEAT_MS = 20_000

/** 心跳定时器接口；测试注入假实现推进时间，生产使用全局定时器。 */
export interface HarnessTimers {
  setInterval(handler: () => void, ms: number): unknown
  clearInterval(handle: unknown): void
}

/** Harness 需要的全部宿主能力；所有持久化与副作用都由这些接口经手。 */
export interface HarnessDeps {
  definitions: AgentDefinition[]
  toolGateway: AgentToolGateway
  providerGateways: AgentProviderGateway
  runStore: AgentRunStore
  eventSink: EventSink
  clock: Clock
  ids: IdGenerator
  media: MediaResolver
  /** 进程实例标识：写入 run 租约，续约与释放只在 owner 匹配时生效。 */
  ownerId: string
  /** 心跳定时器；省略时使用全局定时器，测试可注入假实现。 */
  timers?: HarnessTimers
  baseVerifier?: AgentBaseVerifier
  /** 阶段快照解析；配置时必须同时提供 artifacts，否则拒绝创建 run。 */
  snapshots?: SnapshotProvider
  /** 大对象存储；run 行只保存快照引用，恢复时按内容 hash 校验。 */
  artifacts?: ArtifactStore
  /** 测试注入的审批门：不落持久审批行也不受超时约束，生产路径固定使用存储门。 */
  approvalGate?: ApprovalGate
  eventBus?: AgentEventBus
  /** Skill 版本来源；未提供时带 Skill 绑定的 run 在加载阶段失败并标记审计。 */
  skillStore?: SkillStore
  /** 外部 Agent 运行器注册表；提供后 dispatch 的 external_agent 节点可桥接外部运行。 */
  externalAgents?: ExternalAgentRegistry
}

/** 唯一 Agent 运行时门面：run 生命周期、运行中交互与事件订阅。 */
export interface AgentHarness {
  ensureSession(input: {
    surface: string
    scope: { kind: string; id: string }
    state?: AgentSessionState
  }): Promise<{ session: AgentSessionRecord; created: boolean }>
  createSession(
    input: {
      surface: string
      scope: { kind: string; id: string }
      title?: string
      state?: AgentSessionState
    },
    creationKey: string
  ): Promise<{ session: AgentSessionRecord; created: boolean }>
  listSessions(filter: AgentSessionListFilter): Promise<AgentSessionSummary[]>
  updateSession(
    id: string,
    expectedRowVersion: number,
    state: AgentSessionState,
    title?: string
  ): Promise<AgentSessionRecord>
  archiveSession(id: string, expectedRowVersion: number): Promise<void>
  compactSessionIfNeeded(
    run: AgentRunRecord,
    projection: SessionMemoryProjection
  ): Promise<AgentSessionMemory | null>
  createRun(request: CreateRunInput): Promise<AgentRunRecord>
  getRun(runId: string): Promise<AgentRunRecord | null>
  resume(runId: string): Promise<AgentRunRecord>
  interrupt(runId: string): Promise<void>
  steer(runId: string, text: string): Promise<void>
  injectContext(runId: string, text: string): Promise<void>
  answerUser(runId: string, answers: AgentAskUserAnswers): Promise<void>
  decideApproval(approvalId: string, decision: 'approved' | 'denied'): Promise<{ proofId: string | null }>
  /** 审批进度查询：只读审批行，proof 绑定与调用记录不外露。 */
  getApproval(approvalId: string): Promise<PendingApproval | null>
  /** 会话只读投影：会话行与归属 run 一并返回；会话不存在时为 null。 */
  getSession(sessionId: string): Promise<
    | (AgentSessionRecord & {
        messages: AgentSessionMessage[]
        runs: AgentRunRecord[]
      })
    | null
  >
  awaitTerminal(runId: string, signal?: AbortSignal): Promise<AgentRunRecord>
  subscribe(runId: string, afterSeq?: number, signal?: AbortSignal): AsyncIterable<AgentStreamItem>
  /** 仅供 orchestration.dispatch 工具经 ChildRunFactory 调用；HTTP 层不暴露该入口。 */
  createChildRun(input: ChildRunRequest): Promise<{ runId: string; created: boolean }>
  /** 直接子 run 按创建顺序返回；只读查询，不推进任何编排状态。 */
  listChildRuns(parentRunId: string): Promise<AgentRunRecord[]>
  close(): Promise<void>
}

/** 终态写入的载荷；finishedAt 由门面统一补充，避免调用方各写各的时间。 */
interface SettlePatch {
  status: AgentRunStatus
  output?: AgentOutput | null
  errorCode?: string | null
}

/** 从事件流还原的悬空提问：callId 与问题原文都来自调用开始时写入的 requested 事件。 */
interface PendingAskCall {
  callId: string
  input: AskUserInput
}

/** 重新装填的等待点：invocationId 是原调用审计行的定位，deadline 是本次等待的绝对截止时间。 */
interface PendingAsk {
  callId: string
  input: AskUserInput
  invocationId: string | null
  deadline: number
  timer: ReturnType<typeof setTimeout> | null
  settled: boolean
}

/** 内存等待点同时保存问题原文：回答必须按同一组问题校验，resolve 返回是否真正接收了答案。 */
interface UserWaiter {
  input: AskUserInput
  resolve(answers: UserAnswers): boolean
}

/** 事件负载只接受对象形态；恢复解析对损坏负载保持 fail closed。 */
function eventRecord(event: PersistedAgentEvent): Record<string, unknown> | null {
  const payload = event.payload
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null
  return payload as Record<string, unknown>
}

function stringField(record: Record<string, unknown> | null, key: string): string | null {
  if (!record) return null
  const value = record[key]
  return typeof value === 'string' ? value : null
}

/**
 * 能产生工具结果的 run 始终可以取回被折叠的原文；纯提示词定义不暴露该工具。
 * 该工具由 Harness 注入，定义白名单只负责业务工具授权。
 */
function withToolResultRead(allowedTools: readonly string[]): string[] {
  const tools = [...allowedTools]
  // 没有业务工具的定义不会产生可折叠结果，不需要注入取回工具。
  if (tools.length === 0 || tools.includes(TOOL_RESULT_READ_TOOL_ID)) return tools
  tools.push(TOOL_RESULT_READ_TOOL_ID)
  return tools
}

/** 编排阶段是硬约束：渲染成稳定上下文节，模型不必靠错误码反推顺序与数量。 */
function workflowStagesSection(definition: AgentDefinition): ContextSection | null {
  const stages = definition.orchestration?.stages
  if (!stages || stages.length === 0) return null
  const lines = stages.map((stage, index) => {
    const nodeType = stage.nodeType ?? 'agent'
    const count =
      stage.minCount === stage.maxCount ? `exactly ${stage.maxCount}` : `${stage.minCount}-${stage.maxCount}`
    return `${index + 1}. ${stage.definitionId} (${nodeType}): ${count}`
  })
  return {
    id: 'workflow-stages',
    kind: 'summary',
    text: [
      'Dispatch children with orchestration.dispatch in the following stages:',
      ...lines,
      'A later stage is rejected until every prior stage has reached its minimum count.'
    ].join('\n')
  }
}

/**
 * 事件流里最后一个已开始但未结束的提问调用。问题与超时取自 requested 的原始参数，
 * 结束以 completed 或 tool.result 为准；两者同时缺失才说明调用仍悬空，
 * 恢复不能凭消息内容猜测提问。
 */
function pendingAskCallOf(events: PersistedAgentEvent[]): PendingAskCall | null {
  const calls = new Map<
    string,
    { name: string; argumentsJson: string; started: boolean; finished: boolean }
  >()
  let lastAskId: string | null = null
  for (const event of events) {
    const payload = eventRecord(event)
    if (event.kind === 'tool.call.requested') {
      const rawCall = payload?.call
      if (typeof rawCall !== 'object' || rawCall === null || Array.isArray(rawCall)) continue
      const call = rawCall as Record<string, unknown>
      const id = stringField(call, 'id')
      const name = stringField(call, 'name')
      const argumentsJson = stringField(call, 'argumentsJson')
      if (id === null || name === null || argumentsJson === null) continue
      calls.set(id, { name, argumentsJson, started: false, finished: false })
      if (name === 'agent.ask_user') lastAskId = id
      continue
    }
    const callId = stringField(payload, 'callId')
    if (callId === null) continue
    const call = calls.get(callId)
    if (!call) continue
    if (event.kind === 'tool.call.started') call.started = true
    if (event.kind === 'tool.call.completed' || event.kind === 'tool.result') call.finished = true
  }
  if (lastAskId === null) return null
  const call = calls.get(lastAskId)
  if (!call || !call.started || call.finished) return null
  let value: unknown
  try {
    value = JSON.parse(call.argumentsJson)
  } catch {
    return null
  }
  const parsed = askUserInputSchema.safeParse(value)
  return parsed.success ? { callId: lastAskId, input: parsed.data } : null
}

/** 等待用户回答的定时器不得阻止进程退出；关闭后是否继续等待由门面的 closing 标记决定。 */
function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === 'object') (timer as { unref?: () => void }).unref?.()
}

/** 回答必须逐题命中恢复出的问题集合：缺题、重复与未知题号都拒绝，不把部分答案写成结果。 */
function normalizedAnswers(input: AskUserInput, answers: AgentAskUserAnswers): UserAnswers {
  const expected = new Set(input.questions.map((question) => question.id))
  const seen = new Set<string>()
  const normalized = answers.answers.map((answer) => {
    if (!expected.has(answer.questionId) || seen.has(answer.questionId)) {
      throw new AgentRuntimeError('TOOL_INPUT_INVALID', { reason: 'ANSWER_QUESTION_MISMATCH' })
    }
    seen.add(answer.questionId)
    return { questionId: answer.questionId, value: answer.value, usedDefault: false }
  })
  if (seen.size !== expected.size) {
    throw new AgentRuntimeError('TOOL_INPUT_INVALID', { reason: 'ANSWER_INCOMPLETE' })
  }
  return { answers: normalized }
}

/** 每题都声明默认值时给出超时答案；缺一题就是无默认值，必须按超时失败处理。 */
function defaultAnswersOf(input: AskUserInput): UserAnswers | null {
  const everyDefaulted = input.questions.every((question) => typeof question.defaultValue === 'string')
  if (!everyDefaulted) return null
  return {
    answers: input.questions.map((question) => ({
      questionId: question.id,
      value: question.defaultValue ?? null,
      usedDefault: true
    }))
  }
}

export function createAgentHarness(deps: HarnessDeps): AgentHarness {
  const controllers = new Map<string, AbortController>()
  const emitters = new Map<string, ChunkEmitter>()
  const pendingEmitters = new Map<string, Promise<ChunkEmitter>>()
  const inboxes = new Map<string, RunInbox>()
  const loopTasks = new Set<Promise<void>>()
  // 循环任务按 run 登记：关闭时只等待真正停止的循环，等待用户回答的循环保留等待点。
  const loopTaskByRun = new Map<string, Promise<void>>()
  // 每轮循环的安静停止句柄：关闭挂起中的循环只停心跳，不中止等待本身。
  const loopShutdowns = new Map<string, () => void>()
  // 关闭后不再产生新写入：保留的等待点在超时或心跳路径上都必须短路。
  let closing = false
  // 已保留等待点的 run：重复关闭或 run 被别的实例推进后，本实例仍不能等待这些循环收敛。
  const suspendedLoops = new Set<string>()
  const resumeTasks = new Map<string, Promise<AgentRunRecord>>()
  const terminalWaiters = new Map<string, Set<(run: AgentRunRecord) => void>>()
  const userWaiters = new Map<string, UserWaiter>()
  // 关闭时保留等待点的清理句柄：真正摘除返回 true，已经结算的等待点不能算作保留。
  const userSuspensions = new Map<string, () => boolean>()
  // 进行中的回答与超时提交：关闭先等它们落定，避免关闭期间再出现新的推进。
  const askTasks = new Set<Promise<void>>()
  // 重启后重新装填的提问不绑定循环：回答或超时先补齐 durable 结果，再调度下一段循环。
  const pendingAsks = new Map<string, PendingAsk>()
  // 活跃子 run 按父 run 分组：集合清空即父 run 不再等待子级；级联中断与迟到创建都以它为准。
  const activeChildren = new Map<string, Set<string>>()
  // 父 run 的等待态只由活跃子集合派生；注册与子级收敛共享同一条串行链。
  const parentStatusLocks = new Map<string, Promise<void>>()
  const cancelledParents = new Set<string>()
  // 编排工作流共享的预算账本，键是 Coordinator run；子 run 沿 parentRunId 链继承同一实例。
  const workflowLedgers = new Map<string, BudgetLedger>()
  // 本实例持有的租约及代次：只有当代次仍匹配时释放才生效，迟到的旧循环不能清掉新循环的租约。
  const leasedRuns = new Map<string, number>()
  let leaseSequence = 0
  // 已判定丢失租约的 run：循环的兜底异常与结果路径都不再写事件或状态。
  const lostLeases = new Set<string>()
  const timers: HarnessTimers = deps.timers ?? {
    setInterval: (handler, ms) => setInterval(handler, ms),
    clearInterval: (handle) => {
      clearInterval(handle as ReturnType<typeof setInterval>)
    }
  }
  const policy = createDefaultPolicyEngine()
  const childFactory: ChildRunFactory = {
    createChildRun,
    awaitChildTerminal,
    interruptChild: interrupt
  }

  /** 租约丢失后本进程不再拥有事件的写权：任何持久或临时写入都必须在此处失败关闭。 */
  function assureLeaseHeld(runId: string): void {
    if (lostLeases.has(runId)) throw new AgentRuntimeError('AGENT_LEASE_LOST', { runId })
  }

  /** 循环拿到的是带护栏的 emitter：标记设置后连 ephemeral 通道也不再写。 */
  function fencedEmitter(runId: string, emitter: ChunkEmitter): ChunkEmitter {
    return {
      async emit(body) {
        assureLeaseHeld(runId)
        await emitter.emit(body)
      },
      state: () => emitter.state()
    }
  }

  /** 调用审计与事件链同属 run 的持久记录；丢失租约后两者必须同时停止写入。 */
  function fencedRecorder(runId: string, recorder: ToolInvocationRecorder): ToolInvocationRecorder {
    return {
      async begin(record) {
        assureLeaseHeld(runId)
        return recorder.begin(record)
      },
      async mark(id, status, patch) {
        assureLeaseHeld(runId)
        await recorder.mark(id, status, patch)
      },
      async recordDenied(prepared, denial) {
        assureLeaseHeld(runId)
        await recorder.recordDenied(prepared, denial)
      }
    }
  }

  function findDefinition(definitionId: string, definitionVersion: string): AgentDefinition | null {
    return (
      deps.definitions.find(
        (candidate) => candidate.id === definitionId && candidate.version === definitionVersion
      ) ?? null
    )
  }

  async function approvalTimeoutMs(runId: string): Promise<number> {
    const run = await deps.runStore.getRun(runId)
    const definition = run ? findDefinition(run.definitionId, run.definitionVersion) : null
    return definition?.limits.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS
  }

  let skillRuntimeInstance: SkillRuntime | null = null

  /** Skill 运行时按 store 惰性创建一次：加载快照按 id/版本/hash 驻留，可跨 run 复用。 */
  function skillRuntimeOf(): SkillRuntime {
    if (!deps.skillStore) {
      throw new AgentRuntimeError('SKILL_INVALID', { reason: 'SKILL_STORE_MISSING' })
    }
    skillRuntimeInstance ??= createSkillRuntime({ store: deps.skillStore })
    return skillRuntimeInstance
  }

  /**
   * 加载 run 绑定的 Skill 并发出一次审计。不可用项统一在进入上下文前排除：加载拒绝、
   * 绑定后再变化的 hash、非 active、超出 definition 工具白名单，以及存在审批账本时
   * 没有有效绑定的 Skill，都不进入指令摘要，也不进入可读集合。
   *
   * 绑定 hash 是创建 run 时的授权快照；审批账本（`readApproval`）是当前可运行的授权。
   * 两者缺一即视为待重审：旧 run 不会因为账本刷新而静默获得新内容，未完成绑定的 run
   * 也不会在账本存在时退化成“无绑定直接加载”。审批账本只由实现了该可选能力的宿主提供，
   * 测试/嵌入来源没有账本时保留仅按绑定比较的既有语义。
   */
  async function prepareSkills(
    runId: string,
    definition: AgentDefinition,
    emitter: ChunkEmitter
  ): Promise<{ skills: LoadedSkill[]; rejectedCount: number; loadFailed: boolean }> {
    const refs = definition.skills ?? []
    let loaded: SkillLoadResult
    let bindings: AgentSkillBindingRecord[]
    let approvals: Map<string, SkillApprovalRecord | null> | null = null
    try {
      loaded = await skillRuntimeOf().load(refs)
      bindings = await deps.runStore.listSkillBindings(runId)
      const store = deps.skillStore
      const readApproval = store?.readApproval
      if (store && readApproval) {
        approvals = new Map()
        for (const skill of loaded.skills) {
          approvals.set(
            `${skill.id}@${skill.version}`,
            await readApproval.call(store, { id: skill.id, version: skill.version })
          )
        }
      }
    } catch {
      await emitter.emit({
        kind: 'skill.loaded',
        skills: [],
        rejected: refs.map((ref) => ({ id: ref.id, version: ref.version, reason: 'SKILL_INVALID' as const })),
        ignored: []
      })
      return { skills: [], rejectedCount: refs.length, loadFailed: true }
    }
    const runtime = skillRuntimeOf()
    const skills: LoadedSkill[] = []
    const rejected: SkillRejection[] = [...loaded.rejected]
    for (const skill of loaded.skills) {
      const ref = { id: skill.id, version: skill.version }
      const binding = bindings.find(
        (candidate) => candidate.skillId === skill.id && candidate.skillVersion === skill.version
      )
      // 绑定本身已处于待重审：宿主此前已判定内容变化，无需重复标记；仍记录两侧 hash 供核对。
      if (binding?.status === 'pending_reapproval') {
        rejected.push({
          ref,
          reason: 'SKILL_PENDING_REAPPROVAL',
          detail: `bindingHash=${binding.skillHash};currentHash=${skill.hash}`
        })
        continue
      }
      // 绑定 hash 只代表创建该 run 时看到的内容；之后的任何改动都使授权失效。
      if (binding && binding.skillHash !== skill.hash) {
        try {
          await deps.skillStore?.markPending?.(skill.id, skill.version, skill.hash)
        } catch {
          // 标记失败不改变本次判定：内容与绑定不符时仍不得进入上下文。
        }
        rejected.push({
          ref,
          reason: 'SKILL_HASH_CHANGED',
          detail: `bindingHash=${binding.skillHash};currentHash=${skill.hash}`
        })
        continue
      }
      // 加载结果本身带 pending 状态时同样排除；当前加载器恒返回 active，这里保留为防御。
      if (skill.status !== 'active') {
        rejected.push({ ref, reason: 'SKILL_HASH_CHANGED' })
        continue
      }
      if (!runtime.skillToolsAllowed(definition, skill)) {
        rejected.push({ ref, reason: 'SKILL_TOOL_NOT_ALLOWED' })
        continue
      }
      // 有审批账本时，运行必须同时持有该 run 的绑定与账本当前批准；任一缺失都失败关闭。
      if (approvals !== null) {
        const approval = approvals.get(`${skill.id}@${skill.version}`) ?? null
        if (!binding || approval?.status !== 'active' || approval.hash !== skill.hash) {
          const parts = [
            binding ? `bindingHash=${binding.skillHash}` : 'binding=none',
            `currentHash=${skill.hash}`,
            approval ? `approvalHash=${approval.hash};approvalStatus=${approval.status}` : 'approval=none'
          ]
          rejected.push({ ref, reason: 'SKILL_PENDING_REAPPROVAL', detail: parts.join(';') })
          continue
        }
      }
      skills.push(skill)
    }
    await emitter.emit({
      kind: 'skill.loaded',
      skills: skills.map((skill) => ({
        id: skill.id,
        version: skill.version,
        hash: skill.hash,
        status: skill.status
      })),
      rejected: rejected.map((rejection) => ({
        id: rejection.ref.id,
        version: rejection.ref.version,
        reason: rejection.reason,
        ...(rejection.detail === undefined ? {} : { detail: rejection.detail })
      })),
      ignored: loaded.ignored.flatMap((entry) =>
        entry.paths.map((path) => ({ id: entry.ref.id, version: entry.ref.version, path }))
      )
    })
    return { skills, rejectedCount: rejected.length, loadFailed: false }
  }

  async function requireRun(runId: string): Promise<AgentRunRecord> {
    const run = await deps.runStore.getRun(runId)
    if (!run) throw new AgentRuntimeError('AGENT_RUN_NOT_FOUND', { runId })
    return run
  }

  async function notifyTerminal(runId: string): Promise<void> {
    const waiters = terminalWaiters.get(runId)
    if (!waiters || waiters.size === 0) return
    const run = await deps.runStore.getRun(runId)
    if (!run) return
    for (const waiter of [...waiters]) waiter(run)
  }

  async function transition(runId: string, next: AgentRunStatus): Promise<void> {
    const current = await requireRun(runId)
    if (!canTransition(current.status, next)) {
      throw new AgentRuntimeError('AGENT_STATE_TRANSITION_INVALID', {
        runId,
        from: current.status,
        to: next
      })
    }
    await deps.runStore.updateRun(runId, { status: next })
    deps.eventSink.publishStatus(runId, next)
  }

  /**
   * 父 run 的等待态判定按父命令串行：并发派发与子级收敛都在同一条链上读写活跃集合，
   * 迟到的子级注册不会被上一轮“已无活跃子级”的结论覆盖。
   */
  function withParentStatusLock<T>(parentRunId: string, task: () => Promise<T>): Promise<T> {
    const previous = parentStatusLocks.get(parentRunId) ?? Promise.resolve()
    const run = previous.then(task)
    const tail = run.then(
      () => undefined,
      () => undefined
    )
    parentStatusLocks.set(parentRunId, tail)
    return run.finally(() => {
      if (parentStatusLocks.get(parentRunId) === tail) parentStatusLocks.delete(parentRunId)
    })
  }

  /** 编排结束后释放父级串行链；仍有排队的收敛任务时由它们各自收尾。 */
  function releaseParentStatusLock(parentRunId: string): void {
    parentStatusLocks.delete(parentRunId)
  }

  /**
   * 从活跃子集合派生父 run 状态：有活跃子级 ⇒ waiting_child，全部收敛 ⇒ running。
   * 判定与写入同处一个临界区；审批挂起优先级更高，两个方向都不覆盖 waiting_approval。
   */
  async function reconcileParentStatus(parentRunId: string): Promise<void> {
    await withParentStatusLock(parentRunId, async () => {
      if (cancelledParents.has(parentRunId)) {
        if ((activeChildren.get(parentRunId)?.size ?? 0) === 0) activeChildren.delete(parentRunId)
        return
      }
      const active = activeChildren.get(parentRunId)
      if (active && active.size > 0) {
        const current = await deps.runStore.getRun(parentRunId)
        if (!current || current.status !== 'running' || cancelledParents.has(parentRunId)) return
        await transition(parentRunId, 'waiting_child')
        return
      }
      activeChildren.delete(parentRunId)
      const parent = await deps.runStore.getRun(parentRunId)
      if (!parent || parent.status !== 'waiting_child' || cancelledParents.has(parentRunId)) return
      try {
        await transition(parentRunId, 'running')
      } catch (error) {
        // 父 run 可能在读取状态后已并发收敛；子 run 的终态写入不能因此失败。
        if (!(error instanceof AgentRuntimeError) || error.code !== 'AGENT_STATE_TRANSITION_INVALID') {
          throw error
        }
      }
    })
  }

  /**
   * 子 run 收敛后推进父状态：先移除已登记的子级，再由活跃集合派生父状态。
   * 仍在等待其它子级时保持 waiting_child，全部收敛后才回到 running。
   */
  async function afterRunSettled(runId: string): Promise<void> {
    const settled = await deps.runStore.getRun(runId)
    const parentRunId = settled?.parentRunId ?? null
    if (!parentRunId) return
    const remaining = activeChildren.get(parentRunId)
    if (!remaining) return
    remaining.delete(runId)
    await reconcileParentStatus(parentRunId)
  }

  /** 外部 gate 不感知 run 状态，进入/离开挂起时按当前状态推进，重复调用保持幂等。 */
  async function enterApprovalWait(runId: string): Promise<void> {
    const current = await deps.runStore.getRun(runId)
    if (current && current.status === 'running') await transition(runId, 'waiting_approval')
  }

  async function leaveApprovalWait(runId: string): Promise<void> {
    const current = await deps.runStore.getRun(runId)
    if (current && current.status === 'waiting_approval') await transition(runId, 'running')
  }

  async function settle(runId: string, patch: SettlePatch): Promise<void> {
    const current = await requireRun(runId)
    if (!canTransition(current.status, patch.status)) {
      throw new AgentRuntimeError('AGENT_STATE_TRANSITION_INVALID', {
        runId,
        from: current.status,
        to: patch.status
      })
    }
    clearPendingAsk(runId)
    await deps.runStore.updateRun(runId, { ...patch, finishedAt: deps.clock.now() })
    deps.eventSink.publishStatus(runId, patch.status)
    inboxes.delete(runId)
    releaseIdleEmitter(runId)
    // 先推进父状态再唤醒等待方：dispatch 工具恢复执行时父 run 已回到 running。
    await afterRunSettled(runId)
    releaseParentStatusLock(runId)
    await notifyTerminal(runId)
    // 还有活跃循环时由其 finally 在停止写入后释放，避免下一个持有者接手时旧循环仍在追加事件。
    if (!controllers.has(runId)) await releaseRunLease(runId)
  }

  /** 未预期异常也必须经状态机收敛，保证与未来 store 的 canTransition 校验兼容。 */
  async function failRun(runId: string, errorCode: string): Promise<void> {
    const current = await deps.runStore.getRun(runId)
    if (!current || isTerminalRunStatus(current.status)) return
    if (!canTransition(current.status, 'failed')) return
    clearPendingAsk(runId)
    await deps.runStore.updateRun(runId, {
      status: 'failed',
      errorCode,
      finishedAt: deps.clock.now()
    })
    deps.eventSink.publishStatus(runId, 'failed')
    inboxes.delete(runId)
    // 状态已落库后再中止，挂起的 loop 醒来时看到终态，不会再推进新步骤。
    controllers.get(runId)?.abort()
    releaseIdleEmitter(runId)
    await afterRunSettled(runId)
    releaseParentStatusLock(runId)
    await notifyTerminal(runId)
    if (!controllers.has(runId)) await releaseRunLease(runId)
  }

  async function settleOutcome(runId: string, outcome: LoopOutcome): Promise<void> {
    // 租约已丢失时本进程不再拥有推进权：abort 后的取消结果不能覆盖新持有者或待扫描的 run。
    if (lostLeases.has(runId)) return
    const current = await deps.runStore.getRun(runId)
    if (!current || isTerminalRunStatus(current.status)) return
    if (outcome.status === 'completed') {
      await settle(runId, { status: 'completed', output: outcome.output })
    } else if (outcome.status === 'failed' || outcome.status === 'unknown_outcome') {
      await settle(runId, { status: outcome.status, errorCode: outcome.code })
    } else {
      await settle(runId, { status: 'cancelled' })
    }
  }

  /**
   * 释放本实例持有的租约；失败不改变已落库的终态，租约到期后仍可被接管。
   * 传入代次时只有当代次仍持有时才释放，迟到的旧循环不会清掉新循环刚取得的租约。
   */
  async function releaseRunLease(runId: string, generation?: number): Promise<void> {
    const current = leasedRuns.get(runId)
    if (current === undefined) return
    if (generation !== undefined && current !== generation) return
    leasedRuns.delete(runId)
    try {
      await deps.runStore.releaseLease(runId, deps.ownerId)
    } catch {
      // 释放失败只让租约多存活一个 TTL；新持有者需要等过期，终态本身不受影响。
    }
  }

  /**
   * 租约丢失的落点必须服从状态机：running、waiting_approval 与 waiting_child 可以进入
   * unknown_outcome；waiting_user 只能 failed。两者都带 AGENT_LEASE_LOST，交由其后的
   * 业务重试因果说明为何没有结果。
   *
   * 只负责状态行：唯一的终态 error 已由心跳在设置护栏前入队，本函数与之后的
   * 任何路径都不再追加事件；新持有者接管后事件链不会与旧进程的写入交叉。
   */
  async function settleLeaseLost(runId: string): Promise<void> {
    const current = await deps.runStore.getRun(runId)
    if (!current || isTerminalRunStatus(current.status)) return
    const target: AgentRunStatus | null = canTransition(current.status, 'unknown_outcome')
      ? 'unknown_outcome'
      : canTransition(current.status, 'failed')
        ? 'failed'
        : null
    if (target === null) return
    try {
      await settle(runId, { status: target, errorCode: 'AGENT_LEASE_LOST' })
    } catch (error) {
      // 与其它终态写入竞争时以先落库者为准；重复收敛不改变结果。
      if (!(error instanceof AgentRuntimeError) || error.code !== 'AGENT_STATE_TRANSITION_INVALID') {
        throw error
      }
    }
  }

  function inboxOf(runId: string): RunInbox {
    const existing = inboxes.get(runId)
    if (existing) return existing
    const enqueue = deps.runStore.enqueueRunInput
    const claim = deps.runStore.claimRunInputs
    const consume = deps.runStore.consumeRunInputs
    const count = deps.runStore.countQueuedRunInputs
    const inbox: RunInbox =
      enqueue && claim && consume && count
        ? {
            async pushSteer(text) {
              await enqueue.call(deps.runStore, {
                id: deps.ids.next('agentRunInput'),
                runId,
                kind: 'steer',
                text,
                createdAt: deps.clock.now()
              })
            },
            async pushInject(text) {
              await enqueue.call(deps.runStore, {
                id: deps.ids.next('agentRunInput'),
                runId,
                kind: 'inject',
                text,
                createdAt: deps.clock.now()
              })
            },
            async claim() {
              const records = await claim.call(deps.runStore, runId)
              return {
                steers: records.filter((record) => record.kind === 'steer').map((record) => record.text),
                injected: records.filter((record) => record.kind === 'inject').map((record) => record.text),
                inputIds: records.map((record) => record.id)
              }
            },
            consume: (inputIds) => consume.call(deps.runStore, runId, inputIds),
            size: () => count.call(deps.runStore, runId)
          }
        : createRunInbox()
    inboxes.set(runId, inbox)
    return inbox
  }

  /** 无活跃 loop 时释放恢复路径留下的 emitter；活跃 loop 的 emitter 由其 finally 清理。 */
  function releaseIdleEmitter(runId: string): void {
    if (!controllers.has(runId)) emitters.delete(runId)
  }

  /**
   * 恢复路径优先复用活跃 loop 的 emitter；没有活跃 loop 时按事件链尾重建并登记，
   * 并发的恢复共享同一次构建，避免各自从同一链尾发出重复 seq。
   */
  async function emitterFor(run: AgentRunRecord): Promise<ChunkEmitter> {
    const active = emitters.get(run.id)
    if (active) return active
    const pending = pendingEmitters.get(run.id)
    if (pending) return pending
    const build = (async (): Promise<ChunkEmitter> => {
      const events = await deps.runStore.readEvents(run.id, 0)
      const registered = emitters.get(run.id)
      if (registered) return registered
      const last = events[events.length - 1]
      const emitter = createChunkEmitter({
        runId: run.id,
        parentRunId: run.parentRunId,
        clock: deps.clock,
        ids: deps.ids,
        sink: deps.eventSink,
        start: { lastSeq: last?.seq ?? 0, lastHash: last?.eventHash ?? null }
      })
      emitters.set(run.id, emitter)
      return emitter
    })()
    pendingEmitters.set(run.id, build)
    try {
      return await build
    } finally {
      if (pendingEmitters.get(run.id) === build) pendingEmitters.delete(run.id)
    }
  }

  async function returnToRunning(runId: string): Promise<void> {
    const current = await deps.runStore.getRun(runId)
    if (current && current.status === 'waiting_user') await transition(runId, 'running')
  }

  /** 终态或关闭时丢弃装填的提问：迟到超时与迟到的回答都不能再改写已收敛的 run。 */
  function clearPendingAsk(runId: string): void {
    const pending = pendingAsks.get(runId)
    if (!pending) return
    pending.settled = true
    if (pending.timer !== null) clearTimeout(pending.timer)
    pendingAsks.delete(runId)
  }

  /** 原调用审计行按恢复出的 callId 落终态；行缺失时 durable 结果仍是权威记录。 */
  async function markPendingInvocation(
    pending: PendingAsk,
    status: 'succeeded' | 'failed',
    patch: { outputHash?: string; errorCode?: string }
  ): Promise<void> {
    if (pending.invocationId === null) return
    await deps.runStore.updateToolCallStatus(pending.invocationId, status, {
      ...patch,
      finishedAt: deps.clock.now()
    })
  }

  /**
   * 补齐悬空调用的尾部：completed 与 result 经当前链尾的 emitter 追加，
   * seq/hash 与后续回放共享同一条链，调度下一段循环时不需要重写已完成的步骤。
   */
  async function appendAskTail(runId: string, callId: string, result: unknown): Promise<void> {
    const run = await requireRun(runId)
    const emitter = await emitterFor(run)
    await emitter.emit({ kind: 'tool.call.completed', callId })
    await emitter.emit({ kind: 'tool.result', callId, result })
    releaseIdleEmitter(runId)
  }

  /**
   * 恢复等待：问题与超时重新计时，原始调用保持运行中，回答后由 answerUser 补齐结果。
   *
   * 预算仍从最近检查点恢复：检查点之前的步数、工具调用与用量原样保留，
   * 检查点之后发生的调用（包括这次被补齐的提问）不会被重新计数。
   * 这与“从检查点边界继续”的既有语义一致，宁可少算一次工具调用，也不重放已完成步骤。
   */
  async function rearmPendingAsk(run: AgentRunRecord): Promise<void> {
    if (pendingAsks.has(run.id)) return
    const pendingCall = pendingAskCallOf(await deps.runStore.readEvents(run.id, 0))
    if (!pendingCall) return
    let invocationId: string | null = null
    try {
      for (const record of await deps.runStore.listToolCalls(run.id)) {
        if (record.callId === pendingCall.callId && record.toolId === 'agent.ask_user') {
          invocationId = record.id
        }
      }
    } catch {
      // 审计行读取失败不阻止恢复：结果事件仍能补齐调用，行状态只是对账信息。
      invocationId = null
    }
    const deadline = deps.clock.now() + pendingCall.input.timeoutMs
    const pending: PendingAsk = {
      callId: pendingCall.callId,
      input: pendingCall.input,
      invocationId,
      deadline,
      timer: null,
      settled: false
    }
    pendingAsks.set(run.id, pending)
    pending.timer = setTimeout(
      () => {
        if (pending.settled || closing) return
        trackAsk(
          expirePendingAsk(run.id).catch((error: unknown) => {
            console.error('agent ask timeout failed', error)
          })
        )
      },
      Math.max(0, deadline - deps.clock.now())
    )
    unrefTimer(pending.timer)
  }

  /**
   * 恢复后的提问超时：有默认值时按默认值完成调用并继续循环；
   * 缺默认值时按既有超时语义留下失败结果与错误事件，run 直接失败。
   *
   * 关闭只允许在提交点之前撤回：领取等待点并产生第一条写入后，
   * completed 与 result 必须成对补齐，否则事件流会留下无法再触发的悬空调用。
   */
  async function expirePendingAsk(runId: string): Promise<void> {
    if (closing) return
    const pending = pendingAsks.get(runId)
    if (!pending || pending.settled) return
    const run = await deps.runStore.getRun(runId)
    if (closing) return
    if (!run || run.status !== 'waiting_user') return
    // 状态读取期间回答可能已经领取并提交：复查后再摘除，避免追加第二对事件。
    if (pending.settled || pendingAsks.get(runId) !== pending) return
    pending.settled = true
    pendingAsks.delete(runId)
    if (pending.timer !== null) clearTimeout(pending.timer)
    const defaults = defaultAnswersOf(pending.input)
    if (defaults) {
      await markPendingInvocation(pending, 'succeeded', { outputHash: hashCanonical(defaults) })
      await appendAskTail(runId, pending.callId, { ok: true, output: defaults })
      await transition(runId, 'running')
      const latest = await deps.runStore.getRun(runId)
      if (latest && latest.status === 'running') scheduleLoop(latest)
      return
    }
    await markPendingInvocation(pending, 'failed', { errorCode: 'AGENT_ASK_TIMED_OUT' })
    await appendAskTail(runId, pending.callId, {
      ok: false,
      code: 'AGENT_ASK_TIMED_OUT',
      detail: null
    })
    const run2 = await requireRun(runId)
    const emitter = await emitterFor(run2)
    await emitter.emit({ kind: 'error', code: 'AGENT_ASK_TIMED_OUT', retryable: false })
    releaseIdleEmitter(runId)
    await failRun(runId, 'AGENT_ASK_TIMED_OUT')
  }

  /** 关闭过程中的回答与超时提交统一登记：close 必须先等它们落定，再判断哪些循环可以保留。 */
  function trackAsk(task: Promise<unknown>): void {
    const settled = task.then(
      () => undefined,
      () => undefined
    )
    askTasks.add(settled)
    void settled.then(() => {
      askTasks.delete(settled)
    })
  }

  /** 恢复等待态：并发回答可能已把状态推进到 running，关闭后必须回到可重装的等待点。 */
  async function restoreWaiting(runId: string): Promise<void> {
    let current: AgentRunRecord | null = null
    try {
      current = await deps.runStore.getRun(runId)
    } catch {
      return
    }
    if (!current || current.status !== 'running') return
    try {
      await transition(runId, 'waiting_user')
    } catch (error) {
      // 并发关闭或重复修复可能已先落库；重复等待态不是错误。
      if (!(error instanceof AgentRuntimeError) || error.code !== 'AGENT_STATE_TRANSITION_INVALID') {
        throw error
      }
    }
  }

  /**
   * 关闭后的等待态修复只作用于本实例仍持有的 run：租约已转手时不能把
   * 新持有者的 running 强行改回 waiting_user。修复失败只记录，
   * 关闭本身必须完成，遗留状态交给重启后的 resume 与扫描收敛。
   */
  async function restoreRetainedAfterClose(runId: string): Promise<void> {
    try {
      const current = await deps.runStore.getRun(runId)
      if (!current || current.status !== 'running') return
      if (current.leaseOwner !== deps.ownerId) return
      await transition(runId, 'waiting_user')
    } catch (error) {
      console.error('agent suspension restore failed', error)
    }
  }

  /**
   * 等待用户回答。回答路径由 answerUser 负责恢复 running；超时与中断在这里自行恢复，
   * 保证调用 loop 时 run 已回到可运行状态。等待点先于状态迁移登记，
   * 关闭时只要状态已是 waiting_user，就一定能观察到对应的挂起。
   */
  async function waitForUserAnswer(
    run: AgentRunRecord,
    input: AskUserInput,
    signal: AbortSignal
  ): Promise<UserAnswers> {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let resolveAnswer: ((value: UserAnswers) => void) | null = null
    let rejectAnswer: ((error: Error) => void) | null = null
    const answer = new Promise<UserAnswers>((resolve, reject) => {
      resolveAnswer = resolve
      rejectAnswer = reject
    })
    void answer.catch(() => undefined)
    function detach(): void {
      if (timer !== undefined) clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      userWaiters.delete(run.id)
      userSuspensions.delete(run.id)
    }
    function finish(apply: () => void): boolean {
      if (settled) return false
      settled = true
      detach()
      apply()
      return true
    }
    function onAbort(): void {
      finish(() => rejectAnswer?.(new AgentRuntimeError('AGENT_RUN_CANCELLED', { runId: run.id })))
    }
    function suspend(): boolean {
      // 关闭不写取消结果：等待中的循环保留在 await 上，重启后由事件流重新装填。
      if (settled) return false
      settled = true
      detach()
      return true
    }
    userWaiters.set(run.id, {
      input,
      resolve: (value) => finish(() => resolveAnswer?.(value))
    })
    userSuspensions.set(run.id, suspend)
    timer = setTimeout(() => {
      if (settled || closing) return
      const defaults = defaultAnswersOf(input)
      if (!defaults) {
        finish(() => rejectAnswer?.(new AgentRuntimeError('AGENT_ASK_TIMED_OUT', { runId: run.id })))
        return
      }
      finish(() => resolveAnswer?.(defaults))
    }, input.timeoutMs)
    unrefTimer(timer)
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
    try {
      await transition(run.id, 'waiting_user')
    } catch (error) {
      settled = true
      detach()
      throw error
    }
    let answers: UserAnswers
    try {
      answers = await answer
    } catch (error) {
      await returnToRunning(run.id)
      throw error
    }
    await returnToRunning(run.id)
    return answers
  }

  function scheduleLoop(run: AgentRunRecord, controller?: AbortController): void {
    // 同一 run 只允许一个活跃循环；已登记的其它控制器说明有循环在推进该 run。
    if (controllers.has(run.id) && controllers.get(run.id) !== controller) return
    const task = startLoop(run, controller).catch(() => undefined)
    loopTasks.add(task)
    loopTaskByRun.set(run.id, task)
    void task.then(() => {
      loopTasks.delete(task)
      if (loopTaskByRun.get(run.id) === task) loopTaskByRun.delete(run.id)
    })
  }

  function sessionCheckpointMessage(memory: AgentSessionMemory): AgentMessage {
    const parts = [
      '## Session memory checkpoint',
      memory.summary,
      memory.openQuestions.length > 0
        ? `Open questions:\n${memory.openQuestions.map((question) => `- ${question}`).join('\n')}`
        : null,
      memory.nextStep === null ? null : `Next step: ${memory.nextStep}`
    ].filter((part): part is string => part !== null && part.length > 0)
    let text = parts.join('\n\n')
    const omittedReserve = 80
    let omitted = false
    if (memory.facts.length > 0 && text.length + omittedReserve < SESSION_MEMORY_LIMITS.summaryChars) {
      text += '\n\nDeterministic facts:'
      for (const fact of [...memory.facts].reverse()) {
        const layers = fact.layerIds.length > 0 ? ` layers=${fact.layerIds.join(',')}` : ''
        const line = `\n- [${fact.runId}] ${fact.kind}${layers}: ${fact.text}`
        if (text.length + line.length + omittedReserve > SESSION_MEMORY_LIMITS.summaryChars) {
          omitted = true
          break
        }
        text += line
      }
    }
    if (omitted) text += '\n- Older deterministic facts remain in the Session memory record.'
    return { role: 'system', text: text.slice(0, SESSION_MEMORY_LIMITS.summaryChars) }
  }

  function projectedCurrentMedia(definition: AgentDefinition | null, run: AgentRunRecord): number {
    if (!definition?.projection) return 0
    try {
      return definition.projection
        .project({ snapshot: run.context, steers: [], injected: [] })
        .reduce((count, section) => count + (section.media?.length ?? 0), 0)
    } catch {
      return 0
    }
  }

  async function recalledImagesMessage(images: readonly AgentSessionImage[]): Promise<AgentMessage | null> {
    if (images.length === 0) return null
    const resolved = []
    const unavailable: string[] = []
    for (const image of images) {
      try {
        resolved.push(await deps.media.resolve(image.assetId))
      } catch {
        unavailable.push(`[image unavailable: imageRef=${image.assetId} | ${image.description}]`)
      }
    }
    const text = [
      'Historical images recalled for the current intent:',
      ...images.map(
        (image) => `- imageRef=${image.assetId} | run=${image.runId} | ${image.kind} | ${image.description}`
      ),
      ...unavailable
    ].join('\n')
    return resolved.length > 0 ? { role: 'user', text, images: resolved } : { role: 'user', text }
  }

  /**
   * 会话历史只取当前 run 创建前就已完成的根 run：完成时间固定，恢复时前缀不会因其它
   * run 稍后完成而改变。事件按 run 分别验链后投影为文字历史；旧图片只保留索引，只有当前
   * 意图提供明确证据时才解析预算内的图片字节。检查点覆盖的部分不再重复进入最近窗口。
   */
  async function prepareSessionHistory(
    run: AgentRunRecord
  ): Promise<{ messages: AgentMessage[]; memory: AgentSessionMemory | null }> {
    const runs = await deps.runStore.listSessionRuns(run.sessionId)
    const prior = runs.filter(
      (candidate) => isSessionPrefixRun(candidate, run) && isReplayableModelRun(candidate, findDefinition)
    )
    if (prior.length === 0) return { messages: [], memory: null }
    const eligible = new Set(prior.map((candidate) => candidate.id))
    const grouped = new Map<string, PersistedAgentEvent[]>()
    for (const event of await deps.runStore.listSessionEvents(run.sessionId)) {
      if (!eligible.has(event.runId)) continue
      const list = grouped.get(event.runId)
      if (list) list.push(event)
      else grouped.set(event.runId, [event])
    }
    for (const candidate of prior) {
      const events = grouped.get(candidate.id) ?? []
      const chain = verifyEventChain(events)
      if (!chain.ok) {
        throw new AgentRuntimeError('AGENT_REPLAY_INVALID', {
          reason: 'SESSION_EVENT_CHAIN_INVALID',
          priorRunId: candidate.id,
          seq: chain.seq
        })
      }
    }

    const priorEvents = prior.flatMap((candidate) =>
      [...(grouped.get(candidate.id) ?? [])].sort((left, right) => left.seq - right.seq)
    )
    const fullProjection = projectSessionMemory({
      runs: prior,
      events: priorEvents,
      tailTokens: 0
    })
    if ((await deps.runStore.getSession(run.sessionId)) !== null) {
      await deps.runStore.recordSessionImages(fullProjection.images)
    }

    const previous = await deps.runStore.getSessionMemory(run.sessionId)
    const coveredIndex =
      previous === null ? -1 : prior.findIndex((candidate) => candidate.id === previous.throughRunId)
    const memory = coveredIndex >= 0 ? previous : null
    const tailRuns = memory === null ? prior : prior.slice(coveredIndex + 1)
    const tailIds = new Set(tailRuns.map((candidate) => candidate.id))
    const tailEvents = priorEvents.filter((event) => tailIds.has(event.runId))
    const tailProjection = projectSessionMemory({
      runs: tailRuns,
      events: tailEvents,
      tailTokens: 0
    })
    const definition = findDefinition(run.definitionId, run.definitionVersion)
    const budget = definition?.limits.contextBudgetTokens ?? DEFAULT_CONTEXT_BUDGET_TOKENS
    const tailTokens = budget * SESSION_TAIL_RATIO

    let activeMemory = memory
    let checkpoint = activeMemory === null ? null : sessionCheckpointMessage(activeMemory)
    let window =
      activeMemory === null
        ? tailProjection.checkedMessages
        : buildSessionWindow({
            messages: tailProjection.checkedMessages,
            runBoundaries: tailProjection.runBoundaries,
            tailTokens
          })
    const beforeCompaction = checkpoint === null ? window : [checkpoint, ...window]
    const estimatedBefore = estimateHistoryTokens(beforeCompaction)
    if (tailProjection.throughRunId !== null && estimatedBefore >= budget * SESSION_COMPACT_RATIO) {
      const compacted = await compactSessionIfNeeded(run, {
        ...tailProjection,
        estimatedTokens: estimatedBefore
      })
      if (compacted !== null) {
        activeMemory = compacted
        checkpoint = sessionCheckpointMessage(compacted)
        window = buildSessionWindow({
          messages: tailProjection.checkedMessages,
          runBoundaries: tailProjection.runBoundaries,
          tailTokens
        })
      }
    }

    const messages = checkpoint === null ? [...window] : [checkpoint, ...window]
    const context =
      run.context !== null && typeof run.context === 'object' && !Array.isArray(run.context)
        ? (run.context as Record<string, unknown>)
        : {}
    const intent = typeof context.intent === 'string' ? context.intent : ''
    const targetLayerIds = Array.isArray(context.targetLayerIds)
      ? context.targetLayerIds.filter((layerId): layerId is string => typeof layerId === 'string')
      : []
    const remainingBudget = Math.max(0, budget - estimateHistoryTokens(messages))
    const currentImageTokens = projectedCurrentMedia(definition, run) * MEDIA_TOKEN_ESTIMATE
    const historicalImageBudget = Math.max(
      0,
      Math.min(Math.floor(budget * SESSION_MEMORY_LIMITS.historicalImageBudgetRatio), remainingBudget) -
        currentImageTokens
    )
    const selected =
      intent.length === 0
        ? []
        : selectSessionImages({
            images: fullProjection.images,
            intent,
            targetLayerIds,
            imageBudgetTokens: historicalImageBudget
          })
    const recalled = await recalledImagesMessage(selected)
    if (recalled !== null) messages.push(recalled)

    const required = estimateHistoryTokens(messages)
    if (required > budget) {
      throw new AgentRuntimeError('CONTEXT_BUDGET_EXCEEDED', { required, budget })
    }
    return { messages, memory: activeMemory }
  }

  /**
   * 注册本轮可调用的工具：宿主句柄、已加载 Skill 的参考读取、提问与编排派发。
   * 恢复期的受控重放使用同一份装配；signal 为 null 时不注册提问工具，
   * 因为重新提问需要重新进入等待态，不属于“重放已开始调用”的语义。
   */
  async function buildToolRegistry(
    run: AgentRunRecord,
    definition: AgentDefinition,
    activeSkills: LoadedSkill[],
    allowedTools: readonly string[],
    signal: AbortSignal | null
  ): Promise<ToolRegistry> {
    if (allowedTools.some((toolId) => toolId.startsWith('mcp.')) && deps.toolGateway.ready) {
      await deps.toolGateway.ready()
    }
    const registry = createToolRegistry()
    const handles = deps.toolGateway.list()
    for (const handle of handles) registry.register(handle)
    // artifact 读取依赖内容寻址存储；注册不代表可见，模型仍需定义白名单授权。
    if (deps.artifacts && !handles.some((handle) => handle.id === 'artifact.read')) {
      registry.register(createArtifactReadTool(deps.artifacts))
    }
    if (!handles.some((handle) => handle.id === TOOL_RESULT_READ_TOOL_ID)) {
      registry.register(
        createToolResultReadTool({
          async read(currentRunId, callId) {
            // 存储层支持按 callId 定位时走索引查询；没有该能力的嵌入来源退回事件扫描。
            const lookup = deps.runStore.findToolResult
            if (lookup) return lookup.call(deps.runStore, currentRunId, callId)
            const events = await deps.runStore.readEvents(currentRunId, 0)
            for (const event of events) {
              const payload = eventRecord(event)
              if (event.kind !== 'tool.result' || payload?.callId !== callId) continue
              return payload.result
            }
            return null
          }
        })
      )
    }
    // Skill 参考读取工具只服务本轮实际加载成功的 Skill；未声明白名单时不暴露。
    if (
      activeSkills.length > 0 &&
      allowedTools.includes('skill.read_reference') &&
      !handles.some((handle) => handle.id === 'skill.read_reference')
    ) {
      registry.register(createSkillReadReferenceTool(skillRuntimeOf(), activeSkills))
    }
    if (
      activeSkills.length > 0 &&
      allowedTools.includes('skill.read_instructions') &&
      !handles.some((handle) => handle.id === 'skill.read_instructions')
    ) {
      registry.register(createSkillReadInstructionsTool(skillRuntimeOf(), activeSkills))
    }
    const askUserProvided = handles.some((handle) => handle.id === 'agent.ask_user')
    if (signal !== null && allowedTools.includes('agent.ask_user') && !askUserProvided) {
      registry.register(createAskUserTool((input) => waitForUserAnswer(run, input, signal)))
    }
    const orchestration = definition.orchestration
    if (orchestration) {
      const dispatchProvided = handles.some((handle) => handle.id === 'orchestration.dispatch')
      if (!dispatchProvided) {
        // 配额与证据链按 run 持有；恢复时只用有新证据的历史重建新颖度计数。
        const history = [
          ...(await deps.runStore.listChildResults(run.id))
            .filter((record) => record.novelty !== 'not_applicable')
            .map((record) => ({ resultHash: record.resultHash, definitionId: record.definitionId })),
          // 外部 run 不落 child result，完成态摘要的 outputHash 是它唯一的持久证据；
          // 跟踪器只消费 hash，外部 run id 作为该证据的稳定来源标识。
          ...(await deps.runStore.readEvents(run.id, 0)).flatMap((event) => {
            if (event.kind !== 'external_agent.summary') return []
            const summary = externalRunSummarySchema.safeParse(eventRecord(event)?.summary)
            if (!summary.success || summary.data.status !== 'completed') return []
            if (summary.data.outputHash === null) return []
            return [{ resultHash: summary.data.outputHash, definitionId: summary.data.externalRunId }]
          })
        ]
        registry.register(
          createDispatchTool({
            factory: childFactory,
            workflow: orchestration,
            tracker: createDispatchTracker(orchestration, history, run.depth),
            parentRunId: run.id,
            onResult: (result) => appendChildResult(run.id, result),
            ...(deps.artifacts ? { artifacts: deps.artifacts } : {}),
            // 外部 run 不落 agent_runs 行，摘要经本 run 的事件链持久化；
            // 工具的 onResult 只服务子 run，外部节点不写入 child_result。
            ...(deps.externalAgents ? { externalAgents: deps.externalAgents } : {}),
            emitSummary: async (summary) => {
              // 外部成本不经过模型用量事件，必须在这里记入共享账本才会参与预算上限。
              if (summary.costUsd !== null && Number.isFinite(summary.costUsd) && summary.costUsd >= 0) {
                const ledger = await budgetLedgerFor(run, definition)
                ledger?.charge({ inputTokens: 0, outputTokens: 0, costUsd: summary.costUsd })
              }
              const emitter = await emitterFor(run)
              await emitter.emit({ kind: 'external_agent.summary', summary })
            }
          })
        )
      }
    }
    return registry
  }

  async function startLoop(run: AgentRunRecord, registered?: AbortController): Promise<void> {
    if (!registered && controllers.has(run.id)) return
    const controller = registered ?? new AbortController()
    controllers.set(run.id, controller)
    // emitter 从创建起就带租约护栏；lossEmitter 只保留给心跳追加唯一一条丢失事件。
    let emitter: ChunkEmitter | null = null
    let lossEmitter: ChunkEmitter | null = null
    let heartbeat: unknown = null
    let heartbeatActive = false
    let generation: number | null = null
    function stopHeartbeat(): void {
      if (!heartbeatActive) return
      heartbeatActive = false
      timers.clearInterval(heartbeat)
      heartbeat = null
    }
    async function heartbeatTick(heldGeneration: number): Promise<void> {
      if (closing || !heartbeatActive || controller.signal.aborted) return
      if (leasedRuns.get(run.id) !== heldGeneration || lostLeases.has(run.id)) return
      let renewed = false
      try {
        renewed = await deps.runStore.renewLease(run.id, deps.ownerId, deps.clock.now() + LEASE_TTL_MS)
      } catch {
        // 续约读不到租约行与续约被拒绝等价：不继续以持有者身份推进。
        renewed = false
      }
      if (
        renewed ||
        closing ||
        controller.signal.aborted ||
        !heartbeatActive ||
        leasedRuns.get(run.id) !== heldGeneration
      ) {
        return
      }
      // 唯一一条终态 error 先入队再设置护栏：emit 先于标记调用即可排在链尾，
      // 同时标记在 emit 返回前设置，避免循环在等待写入期间追加下一条事件。
      const lossEvent = lossEmitter
        ? lossEmitter.emit({ kind: 'error', code: 'AGENT_LEASE_LOST', retryable: false })
        : Promise.resolve()
      lostLeases.add(run.id)
      stopHeartbeat()
      // 先落终态再中止：循环收到的取消/异常不能把租约丢失覆盖成 cancelled/failed。
      // 收敛失败也必须中止循环；错误只上报，不让丢失持有权的进程继续推进。
      let settlementError: unknown = null
      try {
        await lossEvent.catch(() => undefined)
        await settleLeaseLost(run.id)
      } catch (error) {
        settlementError = error
      } finally {
        controller.abort()
      }
      if (settlementError !== null) {
        console.error('agent lease loss settlement failed', settlementError)
      }
    }
    try {
      // 另一个存活 worker 持有租约时不启动循环：本进程既不写事件也不改终态。
      // 获取本身失败（存储异常）同样不代表所有权争抢失败：不写终态，只上报并结束本次调度。
      let acquired = false
      try {
        acquired = await deps.runStore.acquireLease(run.id, deps.ownerId, deps.clock.now() + LEASE_TTL_MS)
      } catch (error) {
        console.error('agent lease acquire failed', error)
        return
      }
      if (!acquired) return
      leaseSequence += 1
      generation = leaseSequence
      leasedRuns.set(run.id, generation)
      heartbeatActive = true
      heartbeat = timers.setInterval(() => {
        void heartbeatTick(generation ?? 0).catch((error: unknown) => {
          console.error('agent lease heartbeat failed', error)
        })
      }, LEASE_HEARTBEAT_MS)
      loopShutdowns.set(run.id, stopHeartbeat)
      const existing = await deps.runStore.readEvents(run.id, 0)
      const last = existing[existing.length - 1]
      const start = { lastSeq: last?.seq ?? 0, lastHash: last?.eventHash ?? null }
      const current = await deps.runStore.getRun(run.id)
      if (!current || isTerminalRunStatus(current.status)) return
      if (current.status !== 'running') await transition(run.id, 'running')
      const definition = findDefinition(run.definitionId, run.definitionVersion)
      if (!definition) {
        await failRun(run.id, 'AGENT_DEFINITION_NOT_FOUND')
        return
      }
      const rawEmitter = createChunkEmitter({
        runId: run.id,
        parentRunId: run.parentRunId,
        clock: deps.clock,
        ids: deps.ids,
        sink: deps.eventSink,
        start
      })
      lossEmitter = rawEmitter
      emitter = fencedEmitter(run.id, rawEmitter)
      emitters.set(run.id, emitter)
      // 两种执行模式都先校验事件链：seq 缺口或 hash 不符说明记录被删除或改写，继续运行会把
      // 篡改后的历史当作事实。首个可疑 seq 随错误事件持久化，便于事后定位。
      const chain = verifyEventChain(existing)
      if (!chain.ok) {
        try {
          await emitter.emit({
            kind: 'error',
            code: 'AGENT_REPLAY_INVALID',
            retryable: false,
            details: { seq: chain.seq }
          })
        } catch {
          // 审计事件写入失败不能阻止 run 收敛到失败
        }
        await failRun(run.id, 'AGENT_REPLAY_INVALID')
        return
      }
      // 恢复先核对最后一条检查点：水位越过已持久化尾部说明事件被截断，快照承诺不符说明
      // 本轮读取的输入与记录不同。两者都按重放失败收敛，不能从不可信的状态继续推进。
      const checkpointRecovery = recoverLastCheckpoint(existing, run.snapshotRef?.hash ?? null)
      if (!checkpointRecovery.ok) {
        try {
          await emitter.emit({
            kind: 'error',
            code: 'AGENT_REPLAY_INVALID',
            retryable: false,
            details: checkpointRecovery.details
          })
        } catch {
          // 审计事件写入失败不能阻止 run 收敛到失败
        }
        await failRun(run.id, 'AGENT_REPLAY_INVALID')
        return
      }
      // 快照在每次循环启动时解析一次，后续步骤复用同一份对象；引用损坏时不退回内联输入。
      let loopSnapshot: unknown = run.context
      if (run.snapshotRef) {
        const loaded = await loadLoopSnapshot(run.snapshotRef, run.id, deps.artifacts)
        if (!loaded.ok) {
          try {
            await emitter.emit({
              kind: 'error',
              code: 'AGENT_REPLAY_INVALID',
              retryable: false,
              details: { reason: loaded.reason }
            })
          } catch {
            // 审计事件写入失败不能阻止 run 收敛到失败
          }
          await failRun(run.id, 'AGENT_REPLAY_INVALID')
          return
        }
        loopSnapshot = loaded.snapshot
      }
      let initialHistory: AgentMessage[] = []
      let sessionPrefix: AgentMessage[] = []
      if (definition.kind !== 'workflow') {
        try {
          // 会话前缀先于本 run 的事件进入模型历史；恢复时它也必须参与请求 hash 复算。
          sessionPrefix = (await prepareSessionHistory(run)).messages
          // 运行时与重放必须使用同一份物化前缀：旧装配全文退化为有界摘录。
          const replayPrefix = materializeSessionHistory(sessionPrefix)
          // 恢复只接受可重放的记录：请求 hash、系统提示词承诺与历史重建任一不符都拒绝继续。
          const replay = verifyReplay(existing, replayPrefix)
          if (!replay.ok) {
            throw new AgentRuntimeError('AGENT_REPLAY_INVALID', {
              reason: 'REQUEST_HASH_MISMATCH',
              seq: replay.seq
            })
          }
          // 显式升级版本表示作者声明变更兼容，恢复继续；未升级而 hash 漂移按定义被改写拒绝。
          const systemCheck = verifySystemPolicy(
            existing,
            definition.systemPolicy,
            definition.systemPolicyVersion
          )
          if (systemCheck === 'system_changed') {
            throw new AgentRuntimeError('AGENT_SYSTEM_POLICY_CHANGED', {
              reason: 'SYSTEM_HASH_MISMATCH'
            })
          }
          // 崩溃点落在 user 与 assistant 事件之间时，重建历史已含该输入，循环仍会按投影再装配
          // 一条；相邻 user 消息对重放 hash 是一致的，待持久执行复用未消费输入后再消除。
          initialHistory = await resolveHistoryMedia(rebuildHistory(existing, replayPrefix), deps.media)
        } catch (error) {
          const code = error instanceof AgentRuntimeError ? error.code : 'AGENT_REPLAY_INVALID'
          const details =
            error instanceof AgentRuntimeError && Object.keys(error.details).length > 0
              ? error.details
              : undefined
          try {
            await emitter.emit({
              kind: 'error',
              code,
              retryable: false,
              ...(details === undefined ? {} : { details })
            })
          } catch {
            // 审计事件写入失败不能阻止 run 收敛到失败
          }
          await failRun(run.id, code)
          return
        }
      }
      let activeSkills: LoadedSkill[] = []
      if ((definition.skills?.length ?? 0) > 0) {
        const prepared = await prepareSkills(run.id, definition, emitter)
        if (definition.skillsRequired === true) {
          const failureCode = prepared.loadFailed
            ? 'SKILL_INVALID'
            : prepared.rejectedCount > 0
              ? 'SKILL_PENDING_REAPPROVAL'
              : null
          if (failureCode !== null) {
            try {
              await emitter.emit({ kind: 'error', code: failureCode, retryable: false })
            } catch {
              // 审计事件写入失败不能阻止 run 收敛到失败
            }
            await failRun(run.id, failureCode)
            return
          }
        }
        activeSkills = prepared.skills
      }
      const skillScopedTools =
        activeSkills.length === 0
          ? definition.allowedTools
          : skillRuntimeOf().effectiveTools(definition, activeSkills)
      if (definition.allowedTools.length > 0 && skillScopedTools.length === 0) {
        await emitter.emit({ kind: 'error', code: 'SKILL_TOOL_SET_EMPTY', retryable: false })
        await failRun(run.id, 'SKILL_TOOL_SET_EMPTY')
        return
      }
      const allowedTools = withToolResultRead(skillScopedTools)
      const registry = await buildToolRegistry(run, definition, activeSkills, allowedTools, controller.signal)
      const orchestration = definition.orchestration
      const approvalGate = deps.approvalGate
        ? withApprovalLifecycle(deps.approvalGate, {
            enter: enterApprovalWait,
            leave: leaveApprovalWait
          })
        : storeApproval.gate
      // 指令摘要按绑定顺序固定生成一次；每步装配复用同一份文本，保证 contextHash 稳定。
      const skillSections = activeSkills.length > 0 ? skillRuntimeOf().contributeSections(activeSkills) : []
      const branchLedger = await budgetLedgerFor(run, definition)
      // 预算从最后检查点继续，墙钟始终从 run 创建时间起算：多次恢复不会重置任何上限。
      const budget = createRunBudget(definition.limits, deps.clock, {
        ...(branchLedger === undefined ? {} : { ledger: branchLedger }),
        ...(checkpointRecovery.budget === null ? {} : { initial: checkpointRecovery.budget }),
        startedAt: run.createdAt
      })
      const loopInvocations = fencedRecorder(
        run.id,
        createToolInvocationRecorder({
          runId: run.id,
          runStore: deps.runStore,
          ids: deps.ids,
          clock: deps.clock
        })
      )
      // 阶段计划在 run 内不变，随每次装配进入上下文并参与 contextHash。
      const workflowSection = workflowStagesSection(definition)
      const outcome = await runLoop({
        runId: run.id,
        scope: run.scope,
        definition,
        allowedTools,
        snapshot: loopSnapshot,
        registry,
        gateway: deps.providerGateways,
        provider: run.provider,
        emitter,
        inbox: inboxOf(run.id),
        clock: deps.clock,
        media: deps.media,
        budget,
        signal: controller.signal,
        isChild: run.parentRunId !== null,
        ...(orchestration
          ? {
              completionGuard: childCompletionGuard(run.id, definition.childFailurePolicy ?? 'fail_workflow')
            }
          : {}),
        baseHashes: run.baseHashes,
        invocations: loopInvocations,
        policy,
        approvalGate,
        initialHistory,
        historyBaseLength: sessionPrefix.length,
        initialToolResultSeqs: toolResultSeqsOf(existing),
        snapshotRefHash: run.snapshotRef?.hash ?? null,
        ...(skillSections.length > 0 ? { skillSections } : {}),
        outputContract: compileOutputContract(definition.outputSchema, definition.proposalSchema),
        assemble: async (input) => {
          const assembled = await assembleContext({
            systemPolicy: definition.systemPolicy,
            projection: definition.projection,
            snapshot: input.snapshot,
            steers: input.steers,
            injected: input.injected,
            history: input.history,
            budgetTokens: definition.limits.contextBudgetTokens ?? DEFAULT_CONTEXT_BUDGET_TOKENS,
            media: deps.media,
            ...(workflowSection || input.budgetNotice
              ? {
                  extraSections: [
                    ...(workflowSection ? [workflowSection] : []),
                    ...(input.budgetNotice ? [input.budgetNotice] : [])
                  ]
                }
              : {}),
            ...(input.runtimeMedia ? { runtimeMedia: input.runtimeMedia } : {}),
            ...(input.outputContract ? { outputContract: input.outputContract } : {}),
            ...(input.skillSections ? { skillSections: input.skillSections } : {})
          })
          return {
            messages: assembled.messages,
            contextHash: assembled.contextHash,
            estimatedTokens: assembled.estimatedTokens,
            truncations: assembled.truncations
          }
        }
      })
      await settleOutcome(run.id, outcome)
    } catch {
      // 租约丢失已按状态机落库并中止循环；兜底路径不再追加事件或覆盖该终态。
      if (!lostLeases.has(run.id)) {
        if (emitter) {
          try {
            await emitter.emit({ kind: 'error', code: 'SYS_INTERNAL', retryable: false })
          } catch {
            // 审计事件写入失败不能阻止 run 收敛到失败
          }
        }
        await failRun(run.id, 'SYS_INTERNAL')
      }
    } finally {
      stopHeartbeat()
      if (loopShutdowns.get(run.id) === stopHeartbeat) loopShutdowns.delete(run.id)
      if (controllers.get(run.id) === controller) controllers.delete(run.id)
      if (emitter && emitters.get(run.id) === emitter) emitters.delete(run.id)
      // 循环已停止写入；按本次代次释放，迟到的旧循环不会清掉新循环刚取得的租约。
      if (generation !== null) await releaseRunLease(run.id, generation)
      lostLeases.delete(run.id)
    }
  }

  /** 子结果随工具回执落库：恢复时按同一 hash 与新颖度重建证据链。 */
  async function appendChildResult(workflowRunId: string, result: ChildRunResult): Promise<void> {
    await deps.runStore.appendChildResult({
      id: deps.ids.next('agentChildResult'),
      workflowRunId,
      childRunId: result.childRunId,
      definitionId: result.definitionId,
      resultSchema: result.resultSchema,
      resultHash: result.resultHash,
      payload: result.output,
      novelty: result.novelty,
      createdAt: deps.clock.now()
    })
  }

  /** 汇总一个 run 子树的已持久化用量；重复恢复不能重置工作流总预算。 */
  async function workflowUsageOf(rootRunId: string): Promise<{ usd: number; tokens: number }> {
    const pending = [rootRunId]
    const seen = new Set<string>()
    let usd = 0
    let tokens = 0
    while (pending.length > 0) {
      const runId = pending.pop()!
      if (seen.has(runId)) continue
      seen.add(runId)
      for (const event of await deps.runStore.readEvents(runId, 0)) {
        const payload = eventRecord(event)
        if (!payload) continue
        if (event.kind === 'usage') {
          const usage = payload.usage
          if (typeof usage === 'object' && usage !== null && !Array.isArray(usage)) {
            const source = usage as Record<string, unknown>
            if (typeof source.costUsd === 'number' && Number.isFinite(source.costUsd)) usd += source.costUsd
            if (typeof source.inputTokens === 'number' && Number.isFinite(source.inputTokens)) {
              tokens += source.inputTokens
            }
            if (typeof source.outputTokens === 'number' && Number.isFinite(source.outputTokens)) {
              tokens += source.outputTokens
            }
          }
        }
        if (event.kind === 'external_agent.summary') {
          const summary = payload.summary
          if (typeof summary === 'object' && summary !== null && !Array.isArray(summary)) {
            const cost = (summary as Record<string, unknown>).costUsd
            if (typeof cost === 'number' && Number.isFinite(cost)) usd += cost
          }
        }
      }
      pending.push(...(await deps.runStore.listChildRuns(runId)).map((child) => child.id))
    }
    return { usd, tokens }
  }

  /**
   * 共享预算账本：Coordinator 按自身 costBudget 建立一个实例，子 run 沿父链继承同一实例。
   * 启动/恢复时从父 run 和全部子 run 的持久 usage 回填，避免重启重置工作流上限。
   */
  async function budgetLedgerFor(
    run: AgentRunRecord,
    definition: AgentDefinition
  ): Promise<BudgetLedger | undefined> {
    if (definition.orchestration && definition.limits.costBudget) {
      const existing = workflowLedgers.get(run.id)
      if (existing) return existing
      const { meter, limit } = definition.limits.costBudget
      const used = await workflowUsageOf(run.id)
      const ledger = createBudgetLedger(meter === 'usd' ? { usd: limit } : { tokens: limit }, used)
      workflowLedgers.set(run.id, ledger)
      return ledger
    }
    let root = run
    while (root.parentRunId !== null) {
      const ledger = workflowLedgers.get(root.parentRunId)
      if (ledger) return ledger
      const parent = await deps.runStore.getRun(root.parentRunId)
      if (!parent) return undefined
      root = parent
    }
    const rootDefinition = findDefinition(root.definitionId, root.definitionVersion)
    if (!rootDefinition?.orchestration || !rootDefinition.limits.costBudget) return undefined
    return budgetLedgerFor(root, rootDefinition)
  }

  /** 完成守卫按子 run 终态判定：fail_workflow 拒绝产出，continue_degraded 返回失败清单。 */
  function childCompletionGuard(
    parentRunId: string,
    policy: 'fail_workflow' | 'continue_degraded'
  ): () => Promise<CompletionGuardResult> {
    return async () => {
      const children = await deps.runStore.listChildRuns(parentRunId)
      const degraded = children.filter(
        (child) =>
          child.status === 'failed' || child.status === 'cancelled' || child.status === 'unknown_outcome'
      )
      if (policy === 'continue_degraded') {
        return degraded.length > 0
          ? { ok: true, degradedBy: degraded.map((child) => child.id) }
          : { ok: true }
      }
      if (degraded.length === 0) return { ok: true }
      return {
        ok: false,
        code: 'AGENT_CHILD_FAILED',
        details: {
          children: degraded.map((child) => ({
            runId: child.id,
            status: child.status,
            errorCode: child.errorCode
          }))
        }
      }
    }
  }

  function registerActiveChild(parentRunId: string, childRunId: string): void {
    const set = activeChildren.get(parentRunId)
    if (set) {
      set.add(childRunId)
      return
    }
    activeChildren.set(parentRunId, new Set([childRunId]))
  }

  function unregisterActiveChild(parentRunId: string, childRunId: string): void {
    const set = activeChildren.get(parentRunId)
    if (!set) return
    set.delete(childRunId)
    if (set.size === 0) activeChildren.delete(parentRunId)
  }

  /** 父 run 在运行中派发子级：转 waiting_child；审批挂起优先，不覆盖 waiting_approval。 */
  async function enterChildWait(parentRunId: string): Promise<void> {
    await reconcileParentStatus(parentRunId)
  }

  /**
   * 子 run 已落库但尚未调度时的失败收敛：撤销控制器与活跃登记，重读状态后
   * 仅在仍未终态时按取消落库，最后由活跃集合把父 run 从等待态推回 running。
   */
  async function cancelUnstartedChild(
    parentRunId: string,
    childRunId: string,
    controller: AbortController
  ): Promise<void> {
    if (controllers.get(childRunId) === controller) controllers.delete(childRunId)
    controller.abort()
    unregisterActiveChild(parentRunId, childRunId)
    try {
      const current = await deps.runStore.getRun(childRunId)
      if (current && !isTerminalRunStatus(current.status)) {
        try {
          await settle(childRunId, { status: 'cancelled' })
        } catch (error) {
          if (!(error instanceof AgentRuntimeError) || error.code !== 'AGENT_STATE_TRANSITION_INVALID') {
            throw error
          }
        }
      }
    } finally {
      await reconcileParentStatus(parentRunId)
    }
  }

  /**
   * 创建子 run：只接受存在且非终态的编排父 run，子 definition 不得再声明编排。
   * scope/Provider 继承父 run，子 run 使用独立 Session；创建幂等键按父 run 与工具调用 id 固定。
   */
  async function createChildRun(input: ChildRunRequest): Promise<{ runId: string; created: boolean }> {
    const parent = await requireRun(input.parentRunId)
    if (isTerminalRunStatus(parent.status)) {
      throw new AgentRuntimeError('AGENT_RUN_NOT_ACTIVE', {
        runId: parent.id,
        status: parent.status
      })
    }
    const parentDefinition = findDefinition(parent.definitionId, parent.definitionVersion)
    if (!parentDefinition) {
      throw new AgentRuntimeError('AGENT_DEFINITION_NOT_FOUND', {
        definitionId: parent.definitionId,
        definitionVersion: parent.definitionVersion
      })
    }
    const orchestration = parentDefinition.orchestration
    if (!orchestration) {
      throw new AgentRuntimeError('AGENT_MODE_MISMATCH', {
        reason: 'PARENT_NOT_ORCHESTRATING',
        runId: parent.id
      })
    }
    if (!orchestration.allowedChildDefinitionIds?.includes(input.definitionId)) {
      throw new AgentRuntimeError('AGENT_CHILD_DEFINITION_NOT_ALLOWED', {
        parentDefinitionId: parent.definitionId,
        definitionId: input.definitionId
      })
    }
    const childDefinition = findDefinition(input.definitionId, input.definitionVersion)
    if (!childDefinition) {
      throw new AgentRuntimeError('AGENT_DEFINITION_NOT_FOUND', {
        definitionId: input.definitionId,
        definitionVersion: input.definitionVersion
      })
    }
    const errors = validateAgentDefinition(childDefinition)
    if (errors.length > 0) {
      throw new AgentRuntimeError('AGENT_MODE_MISMATCH', { errors })
    }
    if (childDefinition.orchestration) {
      throw new AgentRuntimeError('AGENT_CHILD_MUST_NOT_ORCHESTRATE', {
        definitionId: childDefinition.id
      })
    }
    const depth = parent.depth + 1
    if (depth > orchestration.maxDepth) {
      throw new AgentRuntimeError('AGENT_DISPATCH_DEPTH_EXCEEDED', {
        depth,
        maxDepth: orchestration.maxDepth
      })
    }
    // workflow 子定义不使用 Provider；模型子定义继承父 run 的 Provider 配置。
    const provider = childDefinition.kind === 'workflow' ? null : parent.provider
    if (childDefinition.kind !== 'workflow' && provider === null) {
      throw new AgentRuntimeError('AGENT_PROVIDER_REQUIRED', { definitionId: childDefinition.id })
    }
    // 任务文本进入子 run 的输入快照；子 run 只读自己的快照，不写入父 run 的上下文。
    const context = { ...input.context, task: input.task, label: input.label }
    const inputHash = hashCanonical({
      definitionId: input.definitionId,
      definitionVersion: input.definitionVersion,
      scope: parent.scope,
      context
    })
    const idempotencyKey = `child:${parent.id}:${input.callId}`
    const existing = await deps.runStore.findByIdempotencyKey(idempotencyKey)
    if (existing) {
      assertSameRequest(existing, inputHash, provider)
      return { runId: existing.id, created: false }
    }
    const childId = deps.ids.next('agentRun')
    const snapshot = await resolveRunSnapshot(deps, childId, {
      definitionId: input.definitionId,
      definitionVersion: input.definitionVersion,
      scope: parent.scope,
      context,
      provider,
      idempotencyKey
    })
    let child: AgentRunRecord
    try {
      child = await deps.runStore.createRun({
        id: childId,
        sessionId: deps.ids.next('agentSession'),
        parentRunId: parent.id,
        parentSessionId: parent.sessionId,
        depth,
        workflowName: orchestration.name,
        definitionId: input.definitionId,
        definitionVersion: input.definitionVersion,
        scope: parent.scope,
        inputHash,
        context,
        baseHashes: snapshot.baseHashes,
        snapshotRef: snapshot.snapshotRef,
        provider,
        idempotencyKey,
        createdAt: deps.clock.now()
      })
    } catch (error) {
      const winner = await deps.runStore.findByIdempotencyKey(idempotencyKey)
      if (!winner) throw error
      assertSameRequest(winner, inputHash, provider)
      return { runId: winner.id, created: false }
    }
    // 登记与父取消检查在同一同步段：已返回的子 run 一定能被中断命中。
    const childController = new AbortController()
    controllers.set(child.id, childController)
    registerActiveChild(parent.id, child.id)
    try {
      if (cancelledParents.has(parent.id)) {
        // 父 run 已取消：子 run 不再执行，直接以取消收敛，避免孤儿运行。
        await cancelUnstartedChild(parent.id, child.id, childController)
        return { runId: child.id, created: true }
      }
      try {
        await enterChildWait(parent.id)
      } catch (error) {
        if (!(error instanceof AgentRuntimeError) || error.code !== 'AGENT_STATE_TRANSITION_INVALID') {
          throw error
        }
      }
      const latestParent = await deps.runStore.getRun(parent.id)
      if (
        cancelledParents.has(parent.id) ||
        childController.signal.aborted ||
        !latestParent ||
        isTerminalRunStatus(latestParent.status)
      ) {
        // 中断在登记与调度之间到达：循环不再启动，子 run 直接以取消收敛。
        await cancelUnstartedChild(parent.id, child.id, childController)
        return { runId: child.id, created: true }
      }
      // 子 run 与根 run 使用同一绑定与审批门禁：未绑定的 Skill 不得随子定义静默加载。
      await bindLoadedSkills(child, childDefinition)
      scheduleLoop(child, childController)
      return { runId: child.id, created: true }
    } catch (error) {
      // 派发失败时清理半初始化的子 run；清理异常不能掩盖原始失败。
      try {
        await cancelUnstartedChild(parent.id, child.id, childController)
      } catch {
        // 清理失败保留原始错误，未终态的子 run 行仍可被恢复扫描收敛。
      }
      throw error
    }
  }

  /** 等待子 run 的终态并映射为派发工具的回执；只有 child result 输出才是结果载荷。 */
  async function awaitChildTerminal(
    runId: string,
    signal: AbortSignal
  ): Promise<{
    status: ChildRunStatus
    output: unknown | null
    resultSchema: string
    errorCode: string | null
    durationMs: number
  }> {
    const settled = await awaitTerminal(runId, signal)
    const definition = findDefinition(settled.definitionId, settled.definitionVersion)
    const output = settled.output
    const childResult = output && output.kind === 'child_result' ? output : null
    return {
      status: settled.status as ChildRunStatus,
      output: childResult ? childResult.payload : null,
      resultSchema: childResult?.resultSchema ?? definition?.proposalSchema ?? 'unknown',
      errorCode: settled.errorCode,
      durationMs: Math.max(0, (settled.finishedAt ?? deps.clock.now()) - settled.createdAt)
    }
  }

  /**
   * 幂等键只能复现同一份请求：输入 hash、Provider 选择、会话与因果任一不同都说明键被复用。
   * 省略 sessionId 表示新建会话，重复请求不因首次分配了会话而失配；显式会话必须逐字一致。
   */
  function assertSameRequest(
    existing: AgentRunRecord,
    inputHash: string,
    provider: { connectionId: string; modelId: string } | null,
    sessionId?: string,
    causedByRunId?: string
  ): void {
    const sameProvider =
      existing.provider === null || provider === null
        ? existing.provider === provider
        : existing.provider.connectionId === provider.connectionId &&
          existing.provider.modelId === provider.modelId
    const sameSession = sessionId === undefined || existing.sessionId === sessionId
    const sameCause = (causedByRunId ?? null) === existing.causedByRunId
    if (existing.inputHash !== inputHash || !sameProvider || !sameSession || !sameCause) {
      throw new AgentRuntimeError('IDEMPOTENCY_KEY_REUSED', { scope: 'agentRun' })
    }
  }

  async function createRun(request: CreateRunInput): Promise<AgentRunRecord> {
    const inputHash = hashCanonical({
      definitionId: request.definitionId,
      definitionVersion: request.definitionVersion,
      scope: request.scope,
      context: request.context
    })
    const existing = await deps.runStore.findByIdempotencyKey(request.idempotencyKey)
    if (existing) {
      assertSameRequest(existing, inputHash, request.provider, request.sessionId, request.causedByRunId)
      return existing
    }
    const definition = findDefinition(request.definitionId, request.definitionVersion)
    if (!definition) {
      throw new AgentRuntimeError('AGENT_DEFINITION_NOT_FOUND', {
        definitionId: request.definitionId,
        definitionVersion: request.definitionVersion
      })
    }
    const errors = validateAgentDefinition(definition)
    if (errors.length > 0) {
      throw new AgentRuntimeError('AGENT_MODE_MISMATCH', { errors })
    }
    if (definition.kind !== 'workflow' && request.provider === null) {
      throw new AgentRuntimeError('AGENT_PROVIDER_REQUIRED', { definitionId: definition.id })
    }
    if (definition.kind === 'workflow' && request.provider !== null) {
      throw new AgentRuntimeError('AGENT_MODE_MISMATCH', {
        reason: 'TOOL_WORKFLOW_PROVIDER_NOT_ALLOWED'
      })
    }
    // 显式会话必须已存在：归入不存在的会话会让历史与因果指向无法解析的目标。
    if (request.sessionId !== undefined) {
      const session = await deps.runStore.getSession(request.sessionId)
      if (!session) {
        throw new AgentRuntimeError('AGENT_SESSION_NOT_FOUND', { sessionId: request.sessionId })
      }
      if (
        session.scope !== null &&
        (session.scope.kind !== request.scope.kind || session.scope.id !== request.scope.id)
      ) {
        throw new AgentRuntimeError('AGENT_SESSION_SCOPE_MISMATCH', {
          sessionId: session.id,
          expected: session.scope,
          actual: request.scope
        })
      }
    }
    // 因果只连接已收敛的运行：未终态的前置 run 可能失败或改写结果，不能作为既成事实。
    if (request.causedByRunId !== undefined) {
      const cause = await deps.runStore.getRun(request.causedByRunId)
      if (!cause) throw new AgentRuntimeError('AGENT_RUN_NOT_FOUND', { runId: request.causedByRunId })
      if (!isTerminalRunStatus(cause.status)) {
        throw new AgentRuntimeError('AGENT_CAUSE_NOT_TERMINAL', {
          causedByRunId: cause.id,
          status: cause.status
        })
      }
    }
    const runId = deps.ids.next('agentRun')
    const snapshot = await resolveRunSnapshot(deps, runId, request)
    let run: AgentRunRecord
    try {
      run = await deps.runStore.createRun({
        id: runId,
        sessionId: request.sessionId ?? deps.ids.next('agentSession'),
        parentRunId: null,
        parentSessionId: null,
        causedByRunId: request.causedByRunId ?? null,
        depth: 0,
        workflowName: definition.orchestration?.name ?? null,
        definitionId: request.definitionId,
        definitionVersion: request.definitionVersion,
        scope: request.scope,
        inputHash,
        context: request.context,
        baseHashes: snapshot.baseHashes,
        snapshotRef: snapshot.snapshotRef,
        provider: request.provider,
        idempotencyKey: request.idempotencyKey,
        createdAt: deps.clock.now()
      })
    } catch (error) {
      // 并发创建可能输在唯一约束上：胜者已写入同一个键时按幂等语义返回它。
      const winner = await deps.runStore.findByIdempotencyKey(request.idempotencyKey)
      if (!winner) throw error
      assertSameRequest(winner, inputHash, request.provider, request.sessionId, request.causedByRunId)
      return winner
    }
    await bindLoadedSkills(run, definition)
    scheduleLoop(run)
    return run
  }

  /**
   * 绑定是加载结果的审计副本：只记录当次校验通过的 active Skill，拒绝项已由循环起始的
   * skill.loaded 事件记录。工具声明超出 definition 白名单的 Skill 不写绑定——它没有获得
   * 运行资格，绑定行只应代表真正可能加载进上下文的内容。
   *
   * 来源实现审批账本时，绑定必须与账本一致：首次使用（无批准行）以当前内容激活后绑定；
   * 账本活动且 hash 相同则绑定；账本缺失、待重审或 hash 不同则只写待重审绑定并标记账本，
   * 运行在循环起始会按“无有效绑定”失败关闭。没有账本的测试/嵌入来源沿用仅按 hash 绑定。
   * 加载或写入失败不阻断 run 创建：存在账本时循环不会因为没有绑定而放行 Skill。
   */
  async function bindLoadedSkills(run: AgentRunRecord, definition: AgentDefinition): Promise<void> {
    if ((definition.skills?.length ?? 0) === 0 || !deps.skillStore) return
    try {
      const store = deps.skillStore
      const runtime = skillRuntimeOf()
      const loaded = await runtime.load(definition.skills ?? [])
      const readApproval = store.readApproval
      for (const skill of loaded.skills) {
        if (skill.status !== 'active') continue
        if (!runtime.skillToolsAllowed(definition, skill)) continue
        const ref = { id: skill.id, version: skill.version }
        let status: 'active' | 'pending_reapproval' = 'active'
        if (readApproval) {
          const approval = await readApproval.call(store, ref)
          if (!approval) {
            // 首次使用没有批准行：以当前内容写入活动状态，让本次运行有可核对的授权。
            if (store.activate) {
              await store.activate.call(store, ref, skill.hash)
            } else {
              status = 'pending_reapproval'
            }
          } else if (approval.status !== 'active' || approval.hash !== skill.hash) {
            await store.markPending?.(skill.id, skill.version, skill.hash)
            status = 'pending_reapproval'
          }
        }
        await deps.runStore.recordSkillBinding({
          id: deps.ids.next('skillBinding'),
          runId: run.id,
          skillId: skill.id,
          skillVersion: skill.version,
          skillHash: skill.hash,
          status,
          createdAt: deps.clock.now()
        })
      }
    } catch {
      // skill.loaded 仍是失败运行的权威审计；绑定缺口由循环起始的失败关闭规则兜底。
    }
  }

  async function verifyResumeBase(run: AgentRunRecord): Promise<boolean> {
    if (!deps.baseVerifier) return true
    let recorded: Record<string, string> | null = null
    for (const event of await deps.runStore.readEvents(run.id, 0)) {
      const hashes = checkpointBaseHashes(event)
      if (hashes) recorded = hashes
    }
    if (!recorded) return true
    const changed = await deps.baseVerifier.verify(run.scope, recorded)
    if (changed.length === 0) return true
    // 变更清单随 error 事件持久化，resume 失败的原因在事件流里可核对。
    try {
      const emitter = await emitterFor(run)
      await emitter.emit({
        kind: 'error',
        code: 'AGENT_RESUME_BASE_CHANGED',
        retryable: false,
        details: { changed }
      })
    } catch {
      // 审计事件写入失败不能阻止 run 收敛到失败
    }
    await failRun(run.id, 'AGENT_RESUME_BASE_CHANGED')
    return false
  }

  /**
   * 已开始但还没有 completed/result 的调用，按开始顺序返回。调用身份来自 requested 事件；
   * 任一 started 事件无法与 requested 配对时返回 null——没有身份的调用不能安全重放。
   */
  function interruptedStartedCalls(
    events: PersistedAgentEvent[]
  ): Array<{ callId: string; toolId: string; argumentsJson: string; inputHash: string | null }> | null {
    const calls = new Map<
      string,
      {
        toolId: string
        argumentsJson: string
        inputHash: string | null
        started: boolean
        finished: boolean
      }
    >()
    let unparsedStart = false
    for (const event of events) {
      const payload = eventRecord(event)
      if (event.kind === 'tool.call.requested') {
        const rawCall = payload?.call
        if (typeof rawCall !== 'object' || rawCall === null || Array.isArray(rawCall)) continue
        const call = rawCall as Record<string, unknown>
        const id = stringField(call, 'id')
        const name = stringField(call, 'name')
        const argumentsJson = stringField(call, 'argumentsJson')
        if (id === null || name === null || argumentsJson === null) continue
        calls.set(id, {
          toolId: name,
          argumentsJson,
          inputHash: null,
          started: false,
          finished: false
        })
        continue
      }
      const callId = stringField(payload, 'callId')
      if (callId === null) {
        if (event.kind === 'tool.call.started') unparsedStart = true
        continue
      }
      const call = calls.get(callId)
      if (event.kind === 'tool.call.prepared' && call) {
        const inputHash = stringField(payload, 'inputHash')
        if (inputHash !== null) call.inputHash = inputHash
      }
      if (event.kind === 'tool.call.started') {
        if (call) call.started = true
        else unparsedStart = true
      }
      if (event.kind === 'tool.call.completed' || event.kind === 'tool.result') {
        if (call) call.finished = true
      }
    }
    if (unparsedStart) return null
    const unresolved: Array<{
      callId: string
      toolId: string
      argumentsJson: string
      inputHash: string | null
    }> = []
    for (const [callId, call] of calls) {
      if (!call.started || call.finished) continue
      unresolved.push({
        callId,
        toolId: call.toolId,
        argumentsJson: call.argumentsJson,
        inputHash: call.inputHash
      })
    }
    return unresolved
  }

  /** 恢复重放只需要工具集合：Skill 审计由随后的正常循环重新落一次，这里不重复写事件。 */
  async function recoverySkills(run: AgentRunRecord, definition: AgentDefinition): Promise<LoadedSkill[]> {
    if ((definition.skills?.length ?? 0) === 0) return []
    const silent: ChunkEmitter = {
      async emit() {},
      state: () => ({ lastSeq: 0, lastHash: null })
    }
    try {
      return (await prepareSkills(run.id, definition, silent)).skills
    } catch {
      return []
    }
  }

  /** 恢复后的调用行按 callId 落终态；行缺失时 completed/result 仍是权威记录。 */
  async function markRecoveredInvocation(
    runId: string,
    callId: string,
    status: 'succeeded' | 'failed',
    patch: { outputHash?: string; errorCode?: string }
  ): Promise<void> {
    let recordId: string | null = null
    try {
      for (const record of await deps.runStore.listToolCalls(runId)) {
        if (record.callId === callId) recordId = record.id
      }
    } catch {
      recordId = null
    }
    if (recordId === null) return
    await deps.runStore.updateToolCallStatus(recordId, status, {
      ...patch,
      finishedAt: deps.clock.now()
    })
  }

  /**
   * 受控重放一次中断的调用：只处理已开始且没有 completed/result 的调用，
   * 用同一份 argumentsJson 重新校验并执行，然后把 completed 与 result 追加到原事件链尾。
   * 只读/纯计算调用与等待子级时的派发可以重放；external_agent 派发的 start 没有幂等键，
   * 崩溃后只补一条中断失败结果，绝不再次启动外部运行。其它副作用调用返回 false，
   * 保持原状交给扫描收敛。执行失败也按失败结果补齐链尾，run 仍可继续下一步。
   */
  async function recoverInterruptedCalls(run: AgentRunRecord, definition: AgentDefinition): Promise<boolean> {
    const events = await deps.runStore.readEvents(run.id, 0)
    // 重放执行任何工具之前先验链：不可信的记录不能驱动副作用，也不能成为重放参数。
    if (!verifyEventChain(events).ok) return false
    const unresolved = interruptedStartedCalls(events)
    if (unresolved === null || unresolved.length === 0) return false
    const waitingChild = run.status === 'waiting_child'
    // 只有悬空调用真的用到 Skill 参考读取时才加载 Skill，避免恢复路径重复 Skill 账本写入。
    const activeSkills = unresolved.some(
      (call) => call.toolId === 'skill.read_reference' || call.toolId === 'skill.read_instructions'
    )
      ? await recoverySkills(run, definition)
      : []
    const allowedTools =
      activeSkills.length === 0
        ? definition.allowedTools
        : skillRuntimeOf().effectiveTools(definition, activeSkills)
    const registry = await buildToolRegistry(run, definition, activeSkills, allowedTools, null)
    const attempts = unresolved.map((call) => {
      const spec = registry.resolve(call.toolId)
      return {
        call,
        prepared: registry.prepare({
          toolId: call.toolId,
          version: spec?.version ?? '1.0.0',
          argumentsJson: call.argumentsJson,
          allowedTools
        })
      }
    })
    const isExternalDispatch = (attempt: (typeof attempts)[number]): boolean => {
      if (attempt.call.toolId !== 'orchestration.dispatch' || !attempt.prepared.ok) return false
      const input = attempt.prepared.call.parsedInput
      return (
        typeof input === 'object' &&
        input !== null &&
        (input as { nodeType?: unknown }).nodeType === 'external_agent'
      )
    }
    const replayable = attempts.filter((attempt) => !isExternalDispatch(attempt))
    const resumable = replayable.every((attempt) => {
      const spec = registry.resolve(attempt.call.toolId)
      if (!spec) return false
      // 派发声明 external，但子 run 以 callId 形成幂等键：等待子级的父 run 可以重放。
      if (attempt.call.toolId === 'orchestration.dispatch') return waitingChild
      return spec.sideEffect === 'none' || spec.sideEffect === 'read'
    })
    if (!resumable) return false
    if (waitingChild && !unresolved.some((call) => call.toolId === 'orchestration.dispatch')) {
      return false
    }
    // 先全部校验参数再执行：任一可重放调用与持久化 inputHash 不一致时整体拒绝，
    // 避免前半批已重放、后半批才发现记录不可信；不重放的外部调用不参与该校验。
    for (const attempt of replayable) {
      if (
        attempt.prepared.ok &&
        attempt.call.inputHash !== null &&
        attempt.prepared.call.inputHash !== attempt.call.inputHash
      ) {
        return false
      }
    }
    const emitter = await emitterFor(run)
    const remainingContextTokens = definition.limits.contextBudgetTokens ?? DEFAULT_CONTEXT_BUDGET_TOKENS
    try {
      for (const attempt of attempts) {
        if (isExternalDispatch(attempt)) {
          // 外部 run 已经在崩溃前启动过：补一条失败结果让事件链闭合，模型据此继续。
          const result = { ok: false, code: 'AGENT_RUN_INTERRUPTED', detail: null }
          await emitter.emit({ kind: 'tool.call.completed', callId: attempt.call.callId })
          await emitter.emit({ kind: 'tool.result', callId: attempt.call.callId, result })
          await markRecoveredInvocation(run.id, attempt.call.callId, 'failed', {
            errorCode: 'AGENT_RUN_INTERRUPTED'
          })
          continue
        }
        const { call, prepared } = attempt
        let result: unknown
        let status: 'succeeded' | 'failed'
        let patch: { outputHash?: string; errorCode?: string }
        if (!prepared.ok) {
          result = { ok: false, code: prepared.code, detail: prepared.detail ?? null }
          status = 'failed'
          patch = { errorCode: prepared.code }
        } else {
          const outcome = await registry.executePrepared(prepared.call, {
            runId: run.id,
            callId: call.callId,
            signal: new AbortController().signal,
            clock: deps.clock,
            budget: { remainingContextTokens }
          })
          if (outcome.ok) {
            result = { ok: true, output: outcome.output }
            status = 'succeeded'
            patch = { outputHash: outcome.outputHash }
          } else if (outcome.unknownOutcome) {
            // 受控重放已经越过可判定边界（例如超时），不能把未知副作用伪装成普通失败后继续。
            await emitter.emit({ kind: 'error', code: outcome.code, retryable: false })
            await markRecoveredInvocation(run.id, call.callId, 'failed', {
              errorCode: outcome.code
            })
            await settle(run.id, { status: 'unknown_outcome', errorCode: outcome.code })
            return true
          } else {
            result = { ok: false, code: outcome.code, detail: outcome.detail ?? null }
            status = 'failed'
            patch = { errorCode: outcome.code }
          }
        }
        await emitter.emit({ kind: 'tool.call.completed', callId: call.callId })
        await emitter.emit({ kind: 'tool.result', callId: call.callId, result })
        await markRecoveredInvocation(run.id, call.callId, status, patch)
      }
    } finally {
      releaseIdleEmitter(run.id)
    }
    return true
  }

  async function performResume(runId: string): Promise<AgentRunRecord> {
    const run = await requireRun(runId)
    // 终态 run 不再接受任何推进请求：恢复一个已经收敛的运行只会掩盖调用方的状态误判。
    if (isTerminalRunStatus(run.status)) {
      throw new AgentRuntimeError('AGENT_RUN_NOT_ACTIVE', { runId, status: run.status })
    }
    // 活跃 loop 拥有该 run：恢复请求不能在中途重验基底，否则会把正在推进的运行判死。
    if (controllers.has(runId)) return requireRun(runId)
    if (!(await verifyResumeBase(run))) return requireRun(runId)
    // 等待外部输入的运行没有可继续推进的步骤：问答从事件流重新装填，审批保持原状。
    if (run.status === 'waiting_user' || run.status === 'waiting_approval') {
      // 进程内等待点在重启后已丢失：从事件流重建问题并重新计时，run 保持等待中。
      if (run.status === 'waiting_user') await rearmPendingAsk(run)
      return requireRun(runId)
    }
    // 等待子级时只有悬空的派发调用可以按 callId 幂等重放；没有可重放调用时保持等待。
    if (run.status === 'waiting_child') {
      const definition = findDefinition(run.definitionId, run.definitionVersion)
      if (!definition) return requireRun(runId)
      if (!(await recoverInterruptedCalls(run, definition))) return requireRun(runId)
      const latest = await requireRun(runId)
      if (latest.status === 'waiting_child') await transition(runId, 'running')
      const current = await requireRun(runId)
      if (current.status === 'running') scheduleLoop(current)
      return requireRun(runId)
    }
    const definition = findDefinition(run.definitionId, run.definitionVersion)
    if (definition) await recoverInterruptedCalls(run, definition)
    scheduleLoop(run)
    return requireRun(runId)
  }

  /** 同一 run 的并发 resume 共享一次验证与失败写入，避免重复发射基底变更事件。 */
  function resume(runId: string): Promise<AgentRunRecord> {
    const active = resumeTasks.get(runId)
    if (active) return active
    const task = performResume(runId).finally(() => {
      if (resumeTasks.get(runId) === task) resumeTasks.delete(runId)
    })
    resumeTasks.set(runId, task)
    return task
  }

  /**
   * 中断按级联处理：先登记取消并停父循环，再逐个中断活跃与已持久化的非终态子 run。
   * 没有活跃循环的 run 直接收敛为 cancelled，避免中断被静默忽略留下悬空 run。
   */
  async function interrupt(runId: string): Promise<void> {
    const run = await requireRun(runId)
    if (isTerminalRunStatus(run.status)) return
    cancelledParents.add(runId)
    controllers.get(runId)?.abort()
    const active = activeChildren.get(runId)
    const childIds = new Set<string>(active ?? [])
    for (const child of await deps.runStore.listChildRuns(runId)) {
      if (!isTerminalRunStatus(child.status)) childIds.add(child.id)
    }
    for (const childId of childIds) {
      const child = await deps.runStore.getRun(childId)
      if (!child || isTerminalRunStatus(child.status)) continue
      await interrupt(childId)
    }
    activeChildren.delete(runId)
    if (!controllers.has(runId)) {
      const current = await deps.runStore.getRun(runId)
      if (current && !isTerminalRunStatus(current.status)) {
        try {
          await settle(runId, { status: 'cancelled' })
        } catch (error) {
          if (!(error instanceof AgentRuntimeError) || error.code !== 'AGENT_STATE_TRANSITION_INVALID') {
            throw error
          }
        }
      }
    }
  }

  async function deliver(runId: string, kind: 'steer' | 'inject', text: string): Promise<void> {
    const run = await requireRun(runId)
    if (isTerminalRunStatus(run.status)) {
      throw new AgentRuntimeError('AGENT_RUN_NOT_ACTIVE', { runId, status: run.status })
    }
    const inbox = inboxOf(runId)
    if (kind === 'steer') await inbox.pushSteer(text)
    else await inbox.pushInject(text)
  }

  async function steer(runId: string, text: string): Promise<void> {
    await deliver(runId, 'steer', text)
  }

  async function injectContext(runId: string, text: string): Promise<void> {
    await deliver(runId, 'inject', text)
  }

  /** 关闭已经开始的统一拒绝：客户端在重启后重新提交，而不是接受一半写入的回答。 */
  function refuseClosing(runId: string): AgentRuntimeError {
    return new AgentRuntimeError('AGENT_RUN_NOT_ACTIVE', { runId, reason: 'SERVICE_CLOSING' })
  }

  async function answerUser(runId: string, answers: AgentAskUserAnswers): Promise<void> {
    if (closing) throw refuseClosing(runId)
    const task = performAnswerUser(runId, answers)
    trackAsk(task)
    await task
  }

  /**
   * 回答的提交分两段：提交点之前任何一次关闭检查失败都整体拒绝；
   * 领取等待点并产生第一条写入之后必须补齐成对事件，否则事件流无法再恢复该调用。
   */
  async function performAnswerUser(runId: string, answers: AgentAskUserAnswers): Promise<void> {
    const run = await requireRun(runId)
    if (isTerminalRunStatus(run.status)) {
      throw new AgentRuntimeError('AGENT_RUN_NOT_ACTIVE', { runId, status: run.status })
    }
    if (closing) throw refuseClosing(runId)
    const waiter = userWaiters.get(runId)
    if (waiter) {
      const normalized = normalizedAnswers(waiter.input, answers)
      if (closing) throw refuseClosing(runId)
      // 等待点先于状态迁移登记：读取时状态可能仍是 running，由等待方在返回时完成迁移。
      if (run.status === 'waiting_user') {
        try {
          await transition(runId, 'running')
        } catch (error) {
          // 并发回答可能已经先完成迁移：本调用是输家，等待点由赢家结算。
          if (error instanceof AgentRuntimeError && error.code === 'AGENT_STATE_TRANSITION_INVALID') {
            throw new AgentRuntimeError('AGENT_RUN_NOT_ACTIVE', {
              runId,
              reason: 'NO_PENDING_QUESTION'
            })
          }
          throw error
        }
        if (closing) {
          await restoreWaiting(runId)
          throw refuseClosing(runId)
        }
      } else if (run.status !== 'running') {
        throw new AgentRuntimeError('AGENT_RUN_NOT_ACTIVE', { runId, status: run.status })
      }
      if (!waiter.resolve(normalized)) {
        // 等待点已由赢家或超时结算；状态归等待方与循环所有，这里不能回退。
        throw new AgentRuntimeError('AGENT_RUN_NOT_ACTIVE', { runId, reason: 'NO_PENDING_QUESTION' })
      }
      return
    }
    // 重启后的回答不唤醒内存循环：先把悬空调用补齐为成功结果，再从下一段循环继续。
    const pending = pendingAsks.get(runId)
    if (!pending) {
      if (closing) throw refuseClosing(runId)
      throw new AgentRuntimeError('AGENT_RUN_NOT_ACTIVE', { runId, reason: 'NO_PENDING_QUESTION' })
    }
    const normalized = normalizedAnswers(pending.input, answers)
    if (closing) throw refuseClosing(runId)
    // 领取等待点前先确认 run 仍在等待提问：关闭或其它推进可能已越过回答窗口。
    const current = await deps.runStore.getRun(runId)
    if (closing) throw refuseClosing(runId)
    if (!current || current.status !== 'waiting_user') {
      throw new AgentRuntimeError('AGENT_RUN_NOT_ACTIVE', {
        runId,
        status: current?.status ?? 'missing'
      })
    }
    // 复查与摘除在同一同步段完成：并发超时已经结算时不能追加第二对事件。
    if (pending.settled || pendingAsks.get(runId) !== pending) {
      throw new AgentRuntimeError('AGENT_RUN_NOT_ACTIVE', { runId, reason: 'NO_PENDING_QUESTION' })
    }
    pending.settled = true
    if (pending.timer !== null) clearTimeout(pending.timer)
    pendingAsks.delete(runId)
    await markPendingInvocation(pending, 'succeeded', { outputHash: hashCanonical(normalized) })
    await appendAskTail(runId, pending.callId, { ok: true, output: normalized })
    await transition(runId, 'running')
    const latest = await deps.runStore.getRun(runId)
    if (latest && latest.status === 'running') scheduleLoop(latest)
  }

  async function awaitTerminal(runId: string, signal?: AbortSignal): Promise<AgentRunRecord> {
    const initial = await requireRun(runId)
    if (isTerminalRunStatus(initial.status)) return initial
    if (signal?.aborted) {
      await interrupt(runId)
      throw new AgentRuntimeError('AGENT_RUN_INTERRUPTED', { runId })
    }
    return new Promise<AgentRunRecord>((resolve, reject) => {
      let done = false
      const eventIterator = deps.eventBus ? deps.eventBus.subscribe(runId)[Symbol.asyncIterator]() : null
      function onTerminal(run: AgentRunRecord): void {
        finish(run)
      }
      function onAbort(): void {
        // 等待被中止时先停下运行，避免调用方已经放弃而 run 继续消耗模型预算。
        void interrupt(runId)
          .catch(() => undefined)
          .finally(() => {
            fail(new AgentRuntimeError('AGENT_RUN_INTERRUPTED', { runId }))
          })
      }
      function cleanup(): void {
        if (eventIterator) void eventIterator.return?.()
        signal?.removeEventListener('abort', onAbort)
        const waiters = terminalWaiters.get(runId)
        waiters?.delete(onTerminal)
        if (waiters && waiters.size === 0) terminalWaiters.delete(runId)
      }
      function finish(run: AgentRunRecord): void {
        if (done) return
        done = true
        cleanup()
        resolve(run)
      }
      function fail(error: Error): void {
        if (done) return
        done = true
        cleanup()
        reject(error)
      }
      const waiters = terminalWaiters.get(runId) ?? new Set<(run: AgentRunRecord) => void>()
      terminalWaiters.set(runId, waiters)
      waiters.add(onTerminal)
      signal?.addEventListener('abort', onAbort, { once: true })
      const inspect = async (): Promise<void> => {
        const run = await deps.runStore.getRun(runId)
        if (!run) {
          fail(new AgentRuntimeError('AGENT_RUN_NOT_FOUND', { runId }))
          return
        }
        if (isTerminalRunStatus(run.status)) finish(run)
      }
      const consumeEvents = async (): Promise<void> => {
        // 没有事件总线时保留低频轮询：只靠启动时的一次 inspect 会让未终止的等待永久挂起。
        if (!eventIterator) {
          try {
            while (!done) {
              await pause(TERMINAL_POLL_MS)
              if (done) return
              await inspect()
            }
          } catch (error) {
            fail(error instanceof AgentRuntimeError ? error : new AgentRuntimeError('SYS_INTERNAL'))
          }
          return
        }
        try {
          while (!done) {
            const next = await eventIterator.next()
            if (next.done || done) break
            await inspect()
          }
          if (!done) await inspect()
        } catch (error) {
          fail(error instanceof AgentRuntimeError ? error : new AgentRuntimeError('SYS_INTERNAL'))
        }
      }
      void inspect().catch((error: unknown) => {
        fail(error instanceof AgentRuntimeError ? error : new AgentRuntimeError('SYS_INTERNAL'))
      })
      void consumeEvents()
    })
  }

  async function* subscribe(
    runId: string,
    afterSeq = 0,
    signal?: AbortSignal
  ): AsyncGenerator<AgentStreamItem, void, void> {
    await requireRun(runId)
    if (signal?.aborted) return
    let lastSeq = afterSeq
    const liveQueue: LiveAgentEvent[] = []
    let closed = false
    let busIterator: AsyncIterator<AgentStreamItem> | null = null
    if (deps.eventBus) {
      try {
        busIterator = deps.eventBus.subscribe(runId)[Symbol.asyncIterator]()
      } catch {
        busIterator = null
      }
    }
    // 总线通知只负责唤醒：持久事件仍从存储读取，通知丢失由低频轮询兜底。
    let wakePending: (() => void) | null = null
    let wakePromise: Promise<void> | null = null
    function wake(): void {
      const resolve = wakePending
      wakePending = null
      wakePromise = null
      resolve?.()
    }
    function waitForWake(): Promise<void> {
      wakePromise ??= new Promise((resolve) => {
        wakePending = resolve
      })
      return wakePromise
    }
    if (busIterator) {
      const iterator = busIterator
      const readLive = async (): Promise<void> => {
        try {
          while (!closed) {
            const next = await iterator.next()
            if (next.done || closed) return
            if (next.value.kind === 'live') liveQueue.push(next.value.event)
            wake()
          }
        } catch {
          // 实时流只服务展示；持久事件与状态轮询才是事实来源
        } finally {
          wake()
        }
      }
      void readLive()
    }
    try {
      while (true) {
        if (signal?.aborted) return
        for (const event of await deps.runStore.readEvents(runId, lastSeq)) {
          if (event.seq <= lastSeq) continue
          lastSeq = event.seq
          yield { kind: 'durable', event }
          if (signal?.aborted) return
        }
        while (liveQueue.length > 0) {
          const event = liveQueue.shift()
          if (event) yield { kind: 'live', event }
          if (signal?.aborted) return
        }
        const current = await requireRun(runId)
        if (isTerminalRunStatus(current.status)) {
          yield { kind: 'status', status: current.status }
          return
        }
        await Promise.race([waitForWake(), pause(SUBSCRIBE_FALLBACK_MS, signal)])
      }
    } finally {
      closed = true
      try {
        // 存储层订阅队列只在推送或终态时唤醒；不能等待 return 完成，否则中止路径会一直挂起。
        void busIterator?.return?.()?.catch(() => undefined)
      } catch {
        // 关闭实时流失败不影响已重放的持久事件
      }
    }
  }

  /**
   * 关闭门面等同进程退出：普通循环按取消停止，等待用户回答的循环保留等待点。
   * 保留只能在真正摘除等待点时成立：已经结算的回答由其循环自行收敛，
   * 否则会留下没有驱动与租约的 running run。保留的循环不写取消结果、不再续约，
   * 只停心跳并释放租约；关闭期间任何迟到的超时或心跳都不得再产生写入。
   */
  async function close(): Promise<void> {
    closing = true
    // 进行中的回答先落定：要么完成持久提交，要么在提交点前拒绝，关闭不与之交叉。
    await Promise.allSettled([...askTasks])
    const candidates = new Set<string>(userWaiters.keys())
    for (const runId of suspendedLoops) candidates.add(runId)
    for (const runId of controllers.keys()) {
      try {
        const run = await deps.runStore.getRun(runId)
        if (run?.status === 'waiting_user') candidates.add(runId)
      } catch {
        // 状态不可读时按普通循环中止，关闭不能被单个存储错误永久阻塞。
      }
    }
    const retained = new Set<string>()
    for (const runId of candidates) {
      loopShutdowns.get(runId)?.()
      const suspendedNow = userSuspensions.get(runId)?.() ?? false
      if (suspendedNow || suspendedLoops.has(runId)) {
        suspendedLoops.add(runId)
        retained.add(runId)
      }
    }
    for (const runId of [...pendingAsks.keys()]) clearPendingAsk(runId)
    for (const [runId, controller] of controllers) {
      if (!retained.has(runId)) controller.abort()
    }
    const suspendedTasks = new Set<Promise<void>>()
    for (const [runId, task] of loopTaskByRun) {
      if (suspendedLoops.has(runId)) suspendedTasks.add(task)
    }
    await Promise.allSettled([...loopTasks].filter((task) => !suspendedTasks.has(task)))
    // 并发回答可能在关闭开始后把状态推进到 running：保留的循环必须回到等待态，
    // 重启后的 resume 才能在事件流上重新装填问题。修复早于租约释放，
    // 以本实例仍持有租约为前提；租约已转手的 run 保持新持有者的状态。
    for (const runId of retained) await restoreRetainedAfterClose(runId)
    // 循环在 finally 里释放自己持有的租约；保留的等待点与未进入循环的登记项在这里兜底释放。
    await Promise.allSettled([...leasedRuns.keys()].map((runId) => releaseRunLease(runId)))
    activeChildren.clear()
    parentStatusLocks.clear()
    cancelledParents.clear()
    workflowLedgers.clear()
  }

  async function decideApproval(
    approvalId: string,
    decision: 'approved' | 'denied'
  ): Promise<{ proofId: string | null }> {
    // 审批属于某个 run 的推进；run 已终态时决定不再有意义，也不能再铸造 proof。
    const approval = await deps.runStore.getApproval(approvalId)
    const run = approval ? await deps.runStore.getRun(approval.runId) : null
    if (run && isTerminalRunStatus(run.status)) {
      throw new AgentRuntimeError('AGENT_RUN_NOT_ACTIVE', { runId: run.id, status: run.status })
    }
    return storeApproval.decide(approvalId, decision)
  }

  function getApproval(approvalId: string): Promise<PendingApproval | null> {
    return deps.runStore.getApproval(approvalId)
  }

  function ensureSession(input: {
    surface: string
    scope: { kind: string; id: string }
    state?: AgentSessionState
  }): Promise<{ session: AgentSessionRecord; created: boolean }> {
    return deps.runStore.ensureSession({
      id: deps.ids.next('agentSession'),
      surface: input.surface,
      scope: input.scope,
      title: '新会话',
      titleSource: 'auto',
      state: input.state ?? emptyAgentSessionState(),
      createdAt: deps.clock.now()
    })
  }

  function createSession(
    input: {
      surface: string
      scope: { kind: string; id: string }
      title?: string
      state?: AgentSessionState
    },
    creationKey: string
  ): Promise<{ session: AgentSessionRecord; created: boolean }> {
    if (!deps.runStore.createSession) {
      return Promise.reject(new AgentRuntimeError('AGENT_SESSION_NOT_FOUND'))
    }
    return deps.runStore.createSession(
      {
        id: deps.ids.next('agentSession'),
        surface: input.surface,
        scope: input.scope,
        title: input.title ?? '新会话',
        titleSource: input.title === undefined ? 'auto' : 'manual',
        state: input.state ?? emptyAgentSessionState(),
        createdAt: deps.clock.now()
      },
      creationKey
    )
  }

  function updateSession(
    id: string,
    expectedRowVersion: number,
    state: AgentSessionState,
    title?: string
  ): Promise<AgentSessionRecord> {
    return deps.runStore.updateSession(id, expectedRowVersion, state, title)
  }

  function sessionImageIndex(images: SessionMemoryProjection['images']): string[] {
    const lines: string[] = []
    let chars = 0
    for (const image of [...images].reverse()) {
      const line = `${image.assetId} | ${image.kind} | layers=${image.layerIds.join(',') || 'none'} | run=${image.runId} | ${image.description}`
      if (chars + line.length > SESSION_MEMORY_LIMITS.summaryChars) break
      lines.unshift(line)
      chars += line.length
    }
    return lines
  }

  async function compactSessionIfNeeded(
    run: AgentRunRecord,
    projection: SessionMemoryProjection
  ): Promise<AgentSessionMemory | null> {
    if (
      run.depth !== 0 ||
      projection.throughRunId === null ||
      run.provider === null ||
      run.definitionId === AGENT_SESSION_COMPACT_DEFINITION_ID
    ) {
      return null
    }
    const definition = findDefinition(run.definitionId, run.definitionVersion)
    const budget = definition?.limits.contextBudgetTokens ?? DEFAULT_CONTEXT_BUDGET_TOKENS
    if (projection.estimatedTokens < budget * SESSION_COMPACT_RATIO) return null

    const previous = await deps.runStore.getSessionMemory(run.sessionId)
    if (previous?.sourceHash === projection.sourceHash && previous.throughRunId === projection.throughRunId) {
      return previous
    }
    const failureCount = await deps.runStore.getSessionMemoryFailureCount(run.sessionId)
    if (failureCount >= SESSION_COMPACT_FAILURE_LIMIT) return null

    try {
      const summaryRun = await createRun({
        definitionId: AGENT_SESSION_COMPACT_DEFINITION_ID,
        definitionVersion: AGENT_SESSION_COMPACT_DEFINITION_VERSION,
        scope: { kind: 'agentSession', id: run.sessionId },
        context: {
          previousCheckpoint:
            previous === null
              ? null
              : {
                  summary: previous.summary,
                  openQuestions: previous.openQuestions,
                  nextStep: previous.nextStep
                },
          facts: projection.facts,
          images: sessionImageIndex(projection.images),
          transcript: projection.checkedMessages
        },
        provider: run.provider,
        idempotencyKey: `agent.session.compact:${run.sessionId}:${projection.sourceHash}`
      })
      const settled = await awaitTerminal(summaryRun.id)
      if (settled.status !== 'completed' || settled.output?.kind !== 'proposal') {
        throw new AgentRuntimeError(settled.errorCode ?? 'AGENT_OUTPUT_SCHEMA_INVALID')
      }
      const summary = agentSessionSummaryOutputSchema.parse(settled.output.payload)
      const facts = [...(previous?.facts ?? []), ...projection.facts].slice(-SESSION_MEMORY_LIMITS.facts)
      const tokenCount = estimateTokens(JSON.stringify(summary)) + estimateTokens(JSON.stringify(facts))
      if (tokenCount >= projection.estimatedTokens || tokenCount > budget * 0.6) {
        return null
      }

      const freshRuns = await deps.runStore.listSessionRuns(run.sessionId)
      const freshPrior = freshRuns.filter(
        (candidate) =>
          candidate.depth === 0 &&
          candidate.status === 'completed' &&
          isReplayableModelRun(candidate, findDefinition)
      )
      const previousIndex =
        previous === null ? -1 : freshPrior.findIndex((candidate) => candidate.id === previous.throughRunId)
      const fresh = projectSessionMemory({
        runs: freshPrior.slice(previousIndex + 1),
        events: await deps.runStore.listSessionEvents(run.sessionId),
        tailTokens: 0
      })
      if (fresh.sourceHash !== projection.sourceHash) {
        return null
      }

      const now = deps.clock.now()
      return await deps.runStore.commitSessionMemory(
        {
          sessionId: run.sessionId,
          throughRunId: projection.throughRunId,
          sourceHash: projection.sourceHash,
          summary: summary.summary,
          openQuestions: summary.openQuestions,
          nextStep: summary.nextStep,
          facts,
          summaryRunId: summaryRun.id,
          tokenCount,
          createdAt: previous?.createdAt ?? now,
          updatedAt: now
        },
        previous?.sourceHash ?? projection.sourceHash
      )
    } catch (error) {
      if (error instanceof AgentRuntimeError && error.code === 'SESSION_MEMORY_SOURCE_CHANGED') {
        return null
      }
      await deps.runStore.recordSessionMemoryFailure(run.sessionId, failureCount + 1)
      return null
    }
  }

  /** 会话存在性先判定：缺失时不查 run，避免把空列表误当成已知会话。 */
  async function getSession(sessionId: string): Promise<
    | (AgentSessionRecord & {
        messages: AgentSessionMessage[]
        runs: AgentRunRecord[]
      })
    | null
  > {
    const session = await deps.runStore.getSession(sessionId)
    if (!session) return null
    const runs = await deps.runStore.listSessionRuns(sessionId)
    return {
      ...session,
      messages: projectSessionMessages({
        runs,
        events: await deps.runStore.listSessionEvents(sessionId),
        definitionOf: findDefinition
      }),
      runs
    }
  }

  /** 层级查询只看持久化行：活跃子 run 在创建时即落库，与编排态无关。 */
  function listChildRuns(parentRunId: string): Promise<AgentRunRecord[]> {
    return deps.runStore.listChildRuns(parentRunId)
  }

  const storeApproval = createStoreApprovalGate({
    runStore: deps.runStore,
    ids: deps.ids,
    clock: deps.clock,
    transition,
    resolveTimeoutMs: approvalTimeoutMs
  })

  return {
    ensureSession,
    createSession,
    listSessions: (filter) => {
      if (!deps.runStore.listSessions) return Promise.resolve([])
      return deps.runStore.listSessions(filter)
    },
    updateSession,
    archiveSession: (id, expected) =>
      deps.runStore.archiveSession ? deps.runStore.archiveSession(id, expected) : Promise.resolve(),
    compactSessionIfNeeded,
    createRun,
    getRun: (runId) => deps.runStore.getRun(runId),
    resume,
    interrupt,
    steer,
    injectContext,
    answerUser,
    decideApproval,
    getApproval,
    getSession,
    awaitTerminal,
    subscribe,
    createChildRun,
    listChildRuns,
    close
  }
}
