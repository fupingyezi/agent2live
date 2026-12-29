import type { AgentRunStore, ToolInvocationRecorder } from '../ports/store'
import type { Clock, IdGenerator } from '../ports/runtime'

/**
 * 审计记录写入运行 store；记录 id 由宿主生成，run 归属在构造时绑定。
 * 拒绝记录携带调用方提供的 provider call id，便于与事件流逐条对账。
 */
export function createToolInvocationRecorder(input: {
  runId: string
  runStore: AgentRunStore
  ids: IdGenerator
  clock: Clock
}): ToolInvocationRecorder {
  return {
    async begin(record) {
      const id = input.ids.next('agentToolInvocation')
      await input.runStore.recordToolCall({
        ...record,
        id,
        outputHash: null,
        status: 'prepared',
        errorCode: null,
        finishedAt: null
      })
      return id
    },
    async mark(id, status, patch) {
      await input.runStore.updateToolCallStatus(id, status, patch)
    },
    async recordDenied(prepared, denial) {
      const decidedAt = input.clock.now()
      await input.runStore.recordDeniedToolCall({
        id: input.ids.next('agentToolInvocation'),
        runId: input.runId,
        toolId: prepared.toolId,
        toolVersion: prepared.toolVersion,
        callId: denial.callId,
        inputHash: prepared.inputHash,
        outputHash: null,
        status: 'denied',
        errorCode: denial.errorCode,
        policyRule: denial.rule,
        // 拒绝调用从未开始执行；started_at 是非空列，按决策时间写入。
        startedAt: decidedAt,
        finishedAt: decidedAt
      })
    }
  }
}
