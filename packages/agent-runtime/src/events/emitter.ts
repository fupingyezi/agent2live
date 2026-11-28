import { hashCanonical } from '@agent2live/contracts'
import {
  AgentRuntimeError,
  isDurableChunk,
  type AgentChunkBody,
  type Clock,
  type EventSink,
  type IdGenerator,
  type PersistedAgentEvent
} from '../contracts'

export type EnvelopeDraft = Omit<PersistedAgentEvent, 'eventHash'>

/**
 * 持久事件按 JSON 往返后的形态入链：Date、Buffer 等值与自身 JSON 形态的规范 hash 不同，
 * 先归一化才能让存储行重新复算出同一条链。
 */
function persistedBody(body: AgentChunkBody): AgentChunkBody {
  let serialized: string | undefined
  try {
    serialized = JSON.stringify(body)
  } catch {
    serialized = undefined
  }
  if (serialized === undefined) {
    throw new AgentRuntimeError('SYS_INTERNAL', {
      reason: 'CHUNK_NOT_SERIALIZABLE',
      kind: body.kind
    })
  }
  return JSON.parse(serialized) as AgentChunkBody
}

export function chainEventHash(prevHash: string | null, draft: EnvelopeDraft): string {
  return hashCanonical({ prev: prevHash, ...draft })
}

export interface ChunkEmitter {
  emit(body: AgentChunkBody): Promise<void>
  state(): { lastSeq: number; lastHash: string | null }
}

export function createChunkEmitter(input: {
  runId: string
  parentRunId: string | null
  clock: Clock
  ids: IdGenerator
  sink: EventSink
  start?: { lastSeq: number; lastHash: string | null }
}): ChunkEmitter {
  let lastSeq = input.start?.lastSeq ?? 0
  let lastHash = input.start?.lastHash ?? null
  // seq 与 hash 只能在追加完成后推进，并发 emit 必须排队执行，否则会读到同一份快照并分叉链。
  let durableTail: Promise<void> = Promise.resolve()

  async function appendDurable(body: AgentChunkBody): Promise<void> {
    const persisted = persistedBody(body)
    const seq = lastSeq + 1
    const draft: EnvelopeDraft = {
      schemaVersion: 'agent-chunk/1',
      eventId: input.ids.next('agentEvent'),
      runId: input.runId,
      parentRunId: input.parentRunId,
      seq,
      emittedAt: input.clock.now(),
      kind: persisted.kind,
      payload: persisted
    }
    const eventHash = chainEventHash(lastHash, draft)
    await input.sink.appendDurable({ ...draft, eventHash })
    lastSeq = seq
    lastHash = eventHash
  }

  return {
    async emit(body) {
      if (!isDurableChunk(body.kind)) {
        input.sink.appendLive({
          runId: input.runId,
          kind: body.kind,
          payload: body,
          emittedAt: input.clock.now()
        })
        return
      }
      const durable = durableTail.then(() => appendDurable(body))
      // 队列吞掉失败，让后续事件继续排队；错误仍通过返回值抛给调用方。
      durableTail = durable.then(
        () => undefined,
        () => undefined
      )
      return durable
    },
    state() {
      return { lastSeq, lastHash }
    }
  }
}
