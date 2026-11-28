import type { AgentRunStatus } from '@agent2live/contracts'
import {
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
export interface SweepStore {
  listNonTerminalRuns(): Promise<AgentRunRecord[]>
  readEvents(runId: string, afterSeq: number): Promise<PersistedAgentEvent[]>
  appendDurable(event: PersistedAgentEvent): Promise<void>
  updateRun(
    id: string,
    patch: { status?: AgentRunStatus; errorCode?: string | null; finishedAt?: number | null }
  ): Promise<void>
  publishStatus?(runId: string, status: AgentRunStatus): void
}

/** 单个 run 的扫描结论；reason 只在事件链不可信时给出。 */
export interface SweepResult {
  runId: string
  decision: InterruptionDecision
  reason?: string
}

export interface SweepInput {
  store: SweepStore
  sideEffectOf: (toolId: string) => ToolSideEffect | null
  clock: Clock
  ids: IdGenerator
  /** 收敛时间独立注入，扫描不依赖时钟实现的具体精度。 */
  now?: () => number
}

/** 扫描只追加 durable 事件；实时推送由状态发布承担，emitter 的 live 通道保持空操作。 */
function emitterSink(store: SweepStore): EventSink {
  return {
    appendDurable: (event) => store.appendDurable(event),
    appendLive: () => undefined,
    publishStatus: (runId, status) => store.publishStatus?.(runId, status)
  }
}

/**
 * 审计事件先于状态写入：状态一旦收敛到 unknown_outcome 就不再变化，事件写入失败必须让
 * 启动失败，而不是留下一个无法从事件流解释的终态。
 */
async function convergeUnknownOutcome(
  input: SweepInput,
  run: AgentRunRecord,
  events: PersistedAgentEvent[],
  details: Record<string, unknown>
): Promise<void> {
  const last = events[events.length - 1]
  const emitter = createChunkEmitter({
    runId: run.id,
    parentRunId: run.parentRunId,
    clock: input.clock,
    ids: input.ids,
    sink: emitterSink(input.store),
    start: { lastSeq: last?.seq ?? 0, lastHash: last?.eventHash ?? null }
  })
  await emitter.emit({ kind: 'error', code: 'AGENT_RUN_INTERRUPTED', retryable: false, details })
  const now = input.now ?? (() => input.clock.now())
  await input.store.updateRun(run.id, {
    status: 'unknown_outcome',
    errorCode: 'AGENT_RUN_INTERRUPTED',
    finishedAt: now()
  })
  input.store.publishStatus?.(run.id, 'unknown_outcome')
}

/**
 * 扫描所有非终态运行，按中断位置决定能否继续。事件链先于分类校验：链损坏说明记录可能
 * 被裁剪或改写，分类不能采信事件内容。可继续与等待中的运行保持原状，恢复语义由持久
 * 执行计划承接，扫描本身不做状态变更。
 */
export async function sweepInterruptedRuns(input: SweepInput): Promise<SweepResult[]> {
  const results: SweepResult[] = []
  for (const run of await input.store.listNonTerminalRuns()) {
    const events = await input.store.readEvents(run.id, 0)
    const chain = verifyEventChain(events)
    if (!chain.ok) {
      await convergeUnknownOutcome(input, run, events, {
        decision: 'unknown_outcome',
        reason: 'EVENT_CHAIN_INVALID',
        seq: chain.seq
      })
      results.push({ runId: run.id, decision: 'unknown_outcome', reason: 'EVENT_CHAIN_INVALID' })
      continue
    }
    const decision = classifyInterruption({ status: run.status, events, sideEffectOf: input.sideEffectOf })
    if (decision === 'unknown_outcome') {
      await convergeUnknownOutcome(input, run, events, { decision })
    }
    results.push({ runId: run.id, decision })
  }
  return results
}
