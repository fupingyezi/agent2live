import type { AgentDefinition } from '../agent/definitions'
import type { AgentRunRecord } from '../ports/store'
import type { PersistedAgentEvent } from '../events/types'
import { deriveSessionMessages, foldSurface } from './surface'

/**
 * 会话消息投影：唯一实现位于 surface.ts 的 foldSurface + deriveSessionMessages。
 * 本模块保留门面签名，供 getSession 与测试调用；不再维护独立的归组规则。
 */
export function projectSessionMessages(input: {
  runs: AgentRunRecord[]
  events: PersistedAgentEvent[]
  definitionOf: (definitionId: string, definitionVersion: string) => AgentDefinition | null
}): ReturnType<typeof deriveSessionMessages> {
  const nodes = foldSurface(input.events)
  return deriveSessionMessages({
    runs: input.runs,
    nodes,
    definitionOf: input.definitionOf
  })
}
