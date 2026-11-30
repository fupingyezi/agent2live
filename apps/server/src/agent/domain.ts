import type { AgentDefinition, ToolHandle } from '@agent2live/agent-runtime'

/** 宿主按 scope 种类注册的扩展单元：定义、工具、快照与基底验证同属一个领域。 */
export interface AgentDomainRegistration {
  scopeKind: string
  definitions: readonly AgentDefinition[]
  tools: readonly ToolHandle[]
  resolveSnapshot(
    scopeId: string,
    context: Record<string, unknown>
  ): Promise<{ snapshot: unknown; baseHashes: Record<string, string> }>
  verifyBase(scopeId: string, recorded: Record<string, string>): Promise<string[]>
}
