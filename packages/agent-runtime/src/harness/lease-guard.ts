import { AgentRuntimeError } from '../agent/errors'
import { type ToolInvocationRecorder } from '../ports/store'
import type { ChunkEmitter } from '../events/emitter'
import type { HarnessState } from './harness-state'

/** 租约丢失后本进程不再拥有事件的写权：任何持久或临时写入都必须在此处失败关闭。 */
export function assureLeaseHeld(state: HarnessState, runId: string): void {
  if (state.lostLeases.has(runId)) throw new AgentRuntimeError('AGENT_LEASE_LOST', { runId })
}

/** fencing：用租约序号拒绝过期持有者的写操作。循环拿到的是带护栏的 emitter，标记设置后连 ephemeral 通道也不再写。 */
export function fencedEmitter(state: HarnessState, runId: string, emitter: ChunkEmitter): ChunkEmitter {
  return {
    async emit(body) {
      assureLeaseHeld(state, runId)
      await emitter.emit(body)
    },
    state: () => emitter.state()
  }
}

/** 调用审计与事件链同属 run 的持久记录；丢失租约后两者必须同时停止写入。 */
export function fencedRecorder(
  state: HarnessState,
  runId: string,
  recorder: ToolInvocationRecorder
): ToolInvocationRecorder {
  return {
    async begin(record) {
      assureLeaseHeld(state, runId)
      return recorder.begin(record)
    },
    async mark(id, status, patch) {
      assureLeaseHeld(state, runId)
      await recorder.mark(id, status, patch)
    },
    async recordDenied(prepared, denial) {
      assureLeaseHeld(state, runId)
      await recorder.recordDenied(prepared, denial)
    }
  }
}
