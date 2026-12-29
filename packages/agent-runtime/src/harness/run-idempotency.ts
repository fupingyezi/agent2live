import { AgentRuntimeError } from '../agent/errors'
import { type AgentRunRecord } from '../ports/store'

/**
 * 幂等键只能复现同一份请求：输入 hash、Provider 选择、会话与因果任一不同都说明键被复用。
 * 省略 sessionId 表示新建会话，重复请求不因首次分配了会话而失配；显式会话必须逐字一致。
 */
export function assertSameRequest(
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
