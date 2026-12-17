import { hashCanonical } from '@agent2live/contracts'
import type { AgentChildResultOutput, AgentProposalOutput } from '@agent2live/contracts'
import type { ChunkEmitter } from '../events/emitter'

/**
 * 降级清单进入结果载荷后才能被下游业务看到：对象载荷合并一个字段，
 * 非对象载荷包一层保留原值，两种形态的 hash 都与最终载荷一致。
 */
export function withDegradedBy(payload: unknown, degradedBy: readonly string[]): unknown {
  if (payload !== null && typeof payload === 'object' && !Array.isArray(payload)) {
    return { ...(payload as Record<string, unknown>), degradedBy: [...degradedBy] }
  }
  return { value: payload, degradedBy: [...degradedBy] }
}

/** 有降级项时重封载荷与 hash，不改变结果种类。 */
export function applyDegradedBy(
  output: AgentProposalOutput | AgentChildResultOutput,
  degradedBy: readonly string[] | undefined
): AgentProposalOutput | AgentChildResultOutput {
  if (!degradedBy || degradedBy.length === 0) return output
  const payload = withDegradedBy(output.payload, degradedBy)
  if (output.kind === 'child_result') {
    return { ...output, resultHash: hashCanonical(payload), payload }
  }
  return { ...output, proposalHash: hashCanonical(payload), payload, degradedBy: [...degradedBy] }
}

/** 最终输出的 durable 事件按结果种类区分：子 run 发 child.result，根 run 发 proposal。 */
export async function emitFinalChunk(
  emitter: ChunkEmitter,
  output: AgentProposalOutput | AgentChildResultOutput
): Promise<void> {
  if (output.kind === 'child_result') {
    await emitter.emit({
      kind: 'child.result',
      resultSchema: output.resultSchema,
      resultHash: output.resultHash,
      payload: output.payload
    })
    return
  }
  await emitter.emit({
    kind: 'proposal',
    proposalSchema: output.proposalSchema,
    proposalHash: output.proposalHash,
    payload: output.payload
  })
}
