import { isTerminalRunStatus, type AgentRunStatus } from '@agent2live/contracts'
import {
  AgentRuntimeError,
  canTransition,
  classifyInterruption,
  createChunkEmitter,
  verifyEventChain,
  type AgentRunRecord,
  type Clock,
  type EventSink,
  type IdGenerator,
  type InterruptionDecision,
  type PersistedAgentEvent,
  type ToolSideEffect
} from '@agent2live/agent-runtime'

/** 启动扫描需要的最小存储能力；实时总线与消息表不参与中断判定。 */
export interface SweepStore extends EventSink {
  listNonTerminalRuns(): Promise<AgentRunRecord[]>
  /** converge 前重读运行行，关闭列表快照与收敛之间的窗口。 */
  getRun(id: string): Promise<AgentRunRecord | null>
  readEvents(runId: string, afterSeq: number): Promise<PersistedAgentEvent[]>
  /** 审计事件与终态在同一事务中提交；CAS 失败返回 false 且不产生孤儿事件。 */
  commitInterruption(input: InterruptionCommit): Promise<boolean>
}

export interface InterruptionCommit {
  runId: string
  expectedStatus: AgentRunStatus
  expectedLastSeq: number
  expectedLastHash: string | null
  event: PersistedAgentEvent
  status: 'unknown_outcome' | 'failed'
  errorCode: string
  finishedAt: number
}

/**
 * 未过期且 owner 为本进程时的扫描策略：启动扫描发生在任何循环之前，可以把这种租约
 * 视为上次进程留下的残留；运行期的周期扫描必须把它当作仍存活的循环，不得收敛。
 */
export type StartupLeaseInterpretation = 'treatAsStale' | 'treatAsActive'

/** 扫描结论包含状态机允许的唯一失败落点；可恢复与等待中的结论来自分类器。 */
export type SweepDecision = InterruptionDecision | 'failed'

/** 单个 run 的扫描结论；reason 只在事件链不可信时给出。 */
export interface SweepResult {
  runId: string
  decision: SweepDecision
  reason?: 'EVENT_CHAIN_INVALID'
}

export interface SweepInput {
  store: SweepStore
  sideEffectOf: (toolId: string) => ToolSideEffect | null
  clock: Clock
  ids: IdGenerator
  /** 收敛时间独立注入，扫描不依赖时钟实现的具体精度。 */
  now?: () => number
  /** 当前进程的 worker 标识：启动扫描据此识别上次进程留下的租约。 */
  ownerId?: string
  /** 缺省 treatAsActive（安全侧）：只有启动扫描可以显式选择 treatAsStale。 */
  startupLeaseInterpretation?: StartupLeaseInterpretation
}

/**
 * 其它 worker 持有的未过期租约表示该 run 仍有人在推进，扫描不能按旧事件收敛它。
 * 本进程持有的未过期租约在 treatAsStale 模式下视为上次崩溃的残留，其余模式按存活处理。
 * 无租约的行没有可信任的持有者，与过期租约一样视为可处理；
 * 到期判断与存储的获取条件保持一致：expires_at <= now 即视为过期。
 */
function leaseBlocksSweep(
  run: AgentRunRecord,
  now: number,
  ownerId: string | undefined,
  startupLeaseInterpretation: StartupLeaseInterpretation
): boolean {
  const owner = run.leaseOwner ?? null
  const expiresAt = run.leaseExpiresAt ?? null
  if (owner === null || expiresAt === null) return false
  if (expiresAt <= now) return false
  if (ownerId !== undefined && owner === ownerId && startupLeaseInterpretation === 'treatAsStale')
    return false
  return true
}

/** 过期只影响审计与扫描归属，中断分类仍由事件流决定。 */
function leaseExpiredAt(run: AgentRunRecord, now: number): boolean {
  const expiresAt = run.leaseExpiresAt ?? null
  return expiresAt !== null && expiresAt <= now
}

/** 收敛目标与审计内容；状态机不允许 unknown_outcome 时改走可落败的 failed。 */
interface Convergence {
  status: 'unknown_outcome' | 'failed'
  errorCode: string
  details: Record<string, unknown>
}

/**
 * 链损坏的收敛目标必须落在状态机允许的边上：queued 与 waiting_user 不能直接转
 * unknown_outcome，此时记为 failed 与重放错误码，避免每次启动都在同一条 run 上重复失败。
 */
function chainInvalidConvergence(status: AgentRunStatus, seq: number): Convergence {
  if (canTransition(status, 'unknown_outcome')) {
    return {
      status: 'unknown_outcome',
      errorCode: 'AGENT_RUN_INTERRUPTED',
      details: { decision: 'unknown_outcome', reason: 'EVENT_CHAIN_INVALID', seq }
    }
  }
  return {
    status: 'failed',
    errorCode: 'AGENT_REPLAY_INVALID',
    details: { decision: 'failed', reason: 'EVENT_CHAIN_INVALID', seq }
  }
}

/**
 * 审计事件与终态必须原子提交：任何一方单独落库都会留下无法解释的状态或孤儿事件。
 * 提交使用扫描读到的状态与事件尾作为 CAS 前提，并发推进时只跳过当前 run。
 */
async function converge(
  input: SweepInput,
  run: AgentRunRecord,
  events: PersistedAgentEvent[],
  target: Convergence
): Promise<void> {
  const last = events[events.length - 1]
  let auditEvent: PersistedAgentEvent | null = null
  const emitter = createChunkEmitter({
    runId: run.id,
    parentRunId: run.parentRunId,
    clock: input.clock,
    ids: input.ids,
    sink: {
      async appendDurable(event) {
        auditEvent = event
      },
      appendLive: () => undefined,
      publishStatus: () => undefined
    },
    start: { lastSeq: last?.seq ?? 0, lastHash: last?.eventHash ?? null }
  })
  await emitter.emit({
    kind: 'error',
    code: target.errorCode,
    retryable: false,
    details: target.details
  })
  if (auditEvent === null) throw new AgentRuntimeError('SYS_INTERNAL')
  const now = input.now ?? (() => input.clock.now())
  const committed = await input.store.commitInterruption({
    runId: run.id,
    expectedStatus: run.status,
    expectedLastSeq: last?.seq ?? 0,
    expectedLastHash: last?.eventHash ?? null,
    event: auditEvent,
    status: target.status,
    errorCode: target.errorCode,
    finishedAt: now()
  })
  if (!committed) {
    throw new AgentRuntimeError('AGENT_STATE_TRANSITION_INVALID', { runId: run.id })
  }
  input.store.publishStatus(run.id, target.status)
}

/** 收敛与并发状态推进竞争时以先落库者为准：本轮跳过该 run，不中止其余扫描。 */
async function convergeOrSkip(
  input: SweepInput,
  run: AgentRunRecord,
  events: PersistedAgentEvent[],
  target: Convergence
): Promise<boolean> {
  try {
    await converge(input, run, events, target)
    return true
  } catch (error) {
    if (error instanceof AgentRuntimeError && error.code === 'AGENT_STATE_TRANSITION_INVALID') {
      return false
    }
    throw error
  }
}

/**
 * 扫描所有非终态运行，按中断位置决定能否继续。事件链先于分类校验：链损坏说明记录可能
 * 被裁剪或改写，分类不能采信事件内容。可继续与等待中的运行保持原状，恢复语义由持久
 * 执行计划承接，扫描本身不做状态变更。
 */
export async function sweepInterruptedRuns(input: SweepInput): Promise<SweepResult[]> {
  const results: SweepResult[] = []
  const now = input.now ?? (() => input.clock.now())
  const startupLeaseInterpretation = input.startupLeaseInterpretation ?? 'treatAsActive'
  for (const listed of await input.store.listNonTerminalRuns()) {
    if (leaseBlocksSweep(listed, now(), input.ownerId, startupLeaseInterpretation)) continue
    const events = await input.store.readEvents(listed.id, 0)
    // 列表快照到读事件之间 run 可能已收敛或取得新的存活租约：重读后再决定。
    const run = await input.store.getRun(listed.id)
    if (!run || isTerminalRunStatus(run.status)) continue
    if (leaseBlocksSweep(run, now(), input.ownerId, startupLeaseInterpretation)) continue
    const chain = verifyEventChain(events)
    if (!chain.ok) {
      const target = chainInvalidConvergence(run.status, chain.seq)
      if (await convergeOrSkip(input, run, events, target)) {
        results.push({ runId: run.id, decision: target.status, reason: 'EVENT_CHAIN_INVALID' })
      }
      continue
    }
    const expiredLease = leaseExpiredAt(run, now())
    const decision = classifyInterruption({
      status: run.status,
      events,
      sideEffectOf: input.sideEffectOf
    })
    if (decision === 'unknown_outcome') {
      const target: Convergence = {
        status: 'unknown_outcome',
        errorCode: 'AGENT_RUN_INTERRUPTED',
        details: { decision, ...(expiredLease ? { leaseExpired: true } : {}) }
      }
      if (await convergeOrSkip(input, run, events, target)) {
        results.push({ runId: run.id, decision })
      }
      continue
    }
    results.push({ runId: run.id, decision })
  }
  return results
}
