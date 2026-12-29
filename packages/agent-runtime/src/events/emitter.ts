import { hashCanonical } from '@agent2live/contracts'
import { AgentRuntimeError } from '../agent/errors'
import { isDurableChunk, type AgentChunkBody } from './chunks'
import {
  type AgentMessageSource,
  type AgentSurfaceOp,
  type EventSink,
  type PersistedAgentEvent
} from './types'
import { type Clock, type IdGenerator } from '../ports/runtime'

export type EnvelopeDraft = Omit<PersistedAgentEvent, 'eventHash'>

/** emit 时可显式覆盖 surface 元数据；不传时按事件 kind 推导。 */
export interface SurfaceMeta {
  surfaceOp?: AgentSurfaceOp
  sourceEventSeqs?: number[]
  messageId?: string
  source?: AgentMessageSource
}

/** 按事件 kind 推导默认 surface 操作：只有会话可见消息进 surface。 */
function defaultSurfaceOp(
  body: AgentChunkBody,
  lastAssistantSeq: number | null
): {
  surfaceOp: AgentSurfaceOp
  sourceEventSeqs?: number[]
} {
  if (body.kind === 'assistant.message') {
    return lastAssistantSeq === null
      ? { surfaceOp: 'append' }
      : { surfaceOp: 'replace', sourceEventSeqs: [lastAssistantSeq] }
  }
  if (body.kind === 'user.message') {
    const visible = body.source === 'input' || body.source === 'steer' || body.source === 'inject'
    return { surfaceOp: visible ? 'append' : 'none' }
  }
  if (body.kind === 'child.settled') return { surfaceOp: 'append' }
  return { surfaceOp: 'none' }
}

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
  emit(body: AgentChunkBody, surface?: SurfaceMeta): Promise<void>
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
  // assistant 的 replace 链：指向同 run 内前一条 assistant 的 seq。
  let lastAssistantSeq: number | null = null
  // seq 与 hash 只能在追加完成后推进，并发 emit 必须排队执行，否则会读到同一份快照并分叉链。
  let durableTail: Promise<void> = Promise.resolve()

  async function appendDurable(body: AgentChunkBody, surface: SurfaceMeta): Promise<void> {
    const persisted = persistedBody(body)
    const seq = lastSeq + 1
    const derived = defaultSurfaceOp(persisted, lastAssistantSeq)
    const surfaceOp = surface.surfaceOp ?? derived.surfaceOp
    const sourceEventSeqs = surface.sourceEventSeqs ?? derived.sourceEventSeqs
    const messageId = surfaceOp === 'none' ? undefined : (surface.messageId ?? input.ids.next('agentMessage'))
    const draft: EnvelopeDraft = {
      schemaVersion: 'agent-chunk/2',
      eventId: input.ids.next('agentEvent'),
      runId: input.runId,
      parentRunId: input.parentRunId,
      seq,
      emittedAt: input.clock.now(),
      kind: persisted.kind,
      payload: persisted,
      surfaceOp,
      ...(sourceEventSeqs === undefined ? {} : { sourceEventSeqs }),
      ...(messageId === undefined ? {} : { messageId }),
      ...(surface.source === undefined ? {} : { source: surface.source })
    }
    const eventHash = chainEventHash(lastHash, draft)
    await input.sink.appendDurable({ ...draft, eventHash })
    lastSeq = seq
    lastHash = eventHash
    if (persisted.kind === 'assistant.message') lastAssistantSeq = seq
  }

  return {
    async emit(body, surface = {}) {
      if (!isDurableChunk(body.kind)) {
        input.sink.appendLive({
          runId: input.runId,
          kind: body.kind,
          payload: body,
          emittedAt: input.clock.now()
        })
        return
      }
      const durable = durableTail.then(() => appendDurable(body, surface))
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
