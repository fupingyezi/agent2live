import { z } from 'zod'
import { AgentRuntimeError } from '../agent/errors'
import type { PersistedAgentEvent } from '../events/types'
import type { RecoveredToolExposure } from '../tools/exposure'
import { TOOL_SEARCH_ID, toolIdentitySchema, readToolSearchResult, type ToolIdentity } from '../tools/search'

const catalogSchema = z.array(toolIdentitySchema)
const namesSchema = z.array(z.string())
const callsSchema = z.array(z.object({ name: z.string(), id: z.string() }))

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function invalid(seq: number): never {
  throw new AgentRuntimeError('AGENT_REPLAY_INVALID', { reason: 'TOOL_EXPOSURE_INVALID', seq })
}

function same(a: ToolIdentity, b: ToolIdentity) {
  return a.name === b.name && a.version === b.version && a.schemaHash === b.schemaHash
}

function readCatalog(value: unknown, seq: number): ToolIdentity[] {
  const parsed = catalogSchema.safeParse(value)
  if (!parsed.success || new Set(parsed.data.map((tool) => tool.name)).size !== parsed.data.length)
    invalid(seq)
  return parsed.data
}

function readNames(value: unknown, catalog: ToolIdentity[] | null, seq: number): string[] {
  if (value === undefined) return []
  const parsed = namesSchema.safeParse(value)
  if (!parsed.success || catalog === null || new Set(parsed.data).size !== parsed.data.length) invalid(seq)
  const names = new Set(catalog.map((tool) => tool.name))
  if (parsed.data.some((name) => name !== TOOL_SEARCH_ID && !names.has(name))) invalid(seq)
  return parsed.data
}

class ExposureReplay {
  catalog: ToolIdentity[] | null = null
  readonly selected = new Map<string, ToolIdentity>()
  private names: string[] = []
  private searches = new Set<string>()

  user(body: Record<string, unknown>, seq: number) {
    if (body.toolCatalog !== undefined) {
      if (this.catalog !== null) invalid(seq)
      this.catalog = readCatalog(body.toolCatalog, seq)
    }
    this.names = readNames(body.toolNames, this.catalog, seq)
  }

  assistant(body: Record<string, unknown>, seq: number) {
    if (!this.names.includes(TOOL_SEARCH_ID)) return
    const calls = callsSchema.safeParse(body.toolCalls)
    if (!calls.success) invalid(seq)
    for (const call of calls.data) {
      if (call.name === TOOL_SEARCH_ID) this.searches.add(call.id)
    }
  }

  result(body: Record<string, unknown>) {
    if (typeof body.callId !== 'string' || !this.searches.delete(body.callId)) return
    for (const match of readToolSearchResult(body.result)?.matches ?? []) {
      const original = this.catalog?.find((identity) => same(identity, match))
      if (original) this.selected.set(original.name, original)
    }
  }
}

/** 从原始持久结果恢复选择，即使相应模型历史已经压缩。 */
export function recoverToolExposure(events: readonly PersistedAgentEvent[]): RecoveredToolExposure {
  const replay = new ExposureReplay()
  for (const event of events) {
    const body = recordOf(event.payload)
    if (event.kind === 'user.message') replay.user(body, event.seq)
    if (event.kind === 'assistant.message') replay.assistant(body, event.seq)
    if (event.kind === 'tool.result') replay.result(body)
  }
  return { catalog: replay.catalog, selected: [...replay.selected.values()] }
}

/** 中断调用只可重放当步已发出的工具，旧日志缺字段时维持原有恢复策略。 */
export function lastRequestedToolNames(events: readonly PersistedAgentEvent[]): string[] | null {
  for (let index = events.length - 1; index >= 0; index--) {
    const event = events[index]!
    if (event.kind !== 'assistant.message') continue
    const request = recordOf(recordOf(event.payload).request)
    if (request.toolNames === undefined) return null
    const parsed = namesSchema.safeParse(request.toolNames)
    if (!parsed.success) invalid(event.seq)
    return parsed.data
  }
  return null
}
