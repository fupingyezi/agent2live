import { isTerminalRunStatus } from '@agent2live/contracts'
import {
  AgentRuntimeError,
  type AgentChildTerminalStatus,
  type AgentRunRecord,
  type AgentRunStore
} from '../contracts'
import type { ChunkEmitter } from '../events/emitter'
import type { ChildTerminal } from '../orchestration/tool'

/** 结算事件与观察器只依赖存储和 emitter；子 run 的终态读取由调用方提供。 */
export interface ChildSettlementDeps {
  runStore: AgentRunStore
  emitterFor(run: AgentRunRecord): Promise<ChunkEmitter>
}

export interface ChildSettlement {
  /** 父链上的 durable 结算事件；父 run 已终态或写入失败时静默跳过。 */
  emitChildSettled(
    parentRunId: string,
    childRunId: string,
    callId: string,
    terminal: { status: AgentRunRecord['status']; errorCode: string | null }
  ): Promise<void>
  /** 观察子 run 终态并回调一次；结算回调之后补发 durable 事件。 */
  watchChild(
    childRunId: string,
    callId: string,
    terminalOf: (runId: string) => Promise<ChildTerminal>,
    onSettled: (terminal: ChildTerminal) => Promise<void>
  ): void
}

export function createChildSettlement(deps: ChildSettlementDeps): ChildSettlement {
  // 结算事件按 callId 去重：watchChild 回调与恢复对账都可能尝试写同一条事件。
  const emitted = new Set<string>()

  async function emitChildSettled(
    parentRunId: string,
    childRunId: string,
    callId: string,
    terminal: { status: AgentRunRecord['status']; errorCode: string | null }
  ): Promise<void> {
    const key = `${parentRunId}:${callId}`
    if (emitted.has(key)) return
    const parent = await deps.runStore.getRun(parentRunId)
    if (!parent || isTerminalRunStatus(parent.status)) return
    emitted.add(key)
    try {
      const results = await deps.runStore.listChildResults(parentRunId)
      const resultHash = results.find((result) => result.childRunId === childRunId)?.resultHash ?? null
      const emitter = await deps.emitterFor(parent)
      await emitter.emit({
        kind: 'child.settled',
        childRunId,
        callId,
        status: terminal.status as AgentChildTerminalStatus,
        resultHash,
        errorCode: terminal.errorCode
      })
    } catch {
      // 父 run 已收敛或事件写入失败时，恢复对账会按 child result 补齐通知。
      emitted.delete(key)
    }
  }

  function watchChild(
    childRunId: string,
    callId: string,
    terminalOf: (runId: string) => Promise<ChildTerminal>,
    onSettled: (terminal: ChildTerminal) => Promise<void>
  ): void {
    void (async () => {
      const child = await deps.runStore.getRun(childRunId)
      const parentRunId = child?.parentRunId ?? null
      let terminal: ChildTerminal
      try {
        terminal = await terminalOf(childRunId)
      } catch (error) {
        terminal = {
          status: 'cancelled',
          output: null,
          resultSchema: 'unknown',
          errorCode: error instanceof AgentRuntimeError ? error.code : 'AGENT_CHILD_INTERRUPTED',
          durationMs: 0
        }
      }
      await onSettled(terminal).catch(() => undefined)
      if (parentRunId !== null) {
        await emitChildSettled(parentRunId, childRunId, callId, terminal)
      }
    })()
  }

  return { emitChildSettled, watchChild }
}
