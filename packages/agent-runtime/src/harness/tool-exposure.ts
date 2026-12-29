import type { SkillRuntime } from '../skills/runtime'
import type { LoadedSkill } from '../skills/types'
import type { AgentToolGateway } from '../tools/definition'
import { MCP_TOOL_NAME } from '@agent2live/contracts'
import type { NonPipelineAgentDefinition } from '../agent/definitions'

/** 展开已注册的服务工具，调试视图和执行、恢复使用同一份授权。 */
export function resolveMcpToolIds(
  definition: NonPipelineAgentDefinition,
  handles: readonly { id: string }[]
): readonly string[] {
  if (!definition.mcpServers?.length) return definition.allowedTools
  const servers = new Set(definition.mcpServers)
  const ids = handles
    .map((handle) => handle.id)
    .filter((id) => MCP_TOOL_NAME.test(id) && servers.has(id.split('.')[1]!))
  return [...new Set([...definition.allowedTools, ...ids])]
}

/** 能产生工具结果的 run 都可取回被压缩的原文；纯提示词 run 不暴露该工具。 */
export const TOOL_RESULT_READ_TOOL_ID = 'agent.tool_result.read'

/**
 * 能产生工具结果的 run 始终可以取回被折叠的原文；纯提示词定义不暴露该工具。
 * 该工具由 Harness 注入，定义白名单只负责业务工具授权。
 */
export function withToolResultRead(allowedTools: readonly string[]): string[] {
  const tools = [...allowedTools]
  // 没有业务工具的定义不会产生可折叠结果，不需要注入取回工具。
  if (tools.length === 0 || tools.includes(TOOL_RESULT_READ_TOOL_ID)) return tools
  tools.push(TOOL_RESULT_READ_TOOL_ID)
  return tools
}

export async function discoverToolIds(definition: NonPipelineAgentDefinition, gateway: AgentToolGateway) {
  const servers = new Set(definition.mcpServers ?? [])
  for (const id of definition.allowedTools) {
    if (MCP_TOOL_NAME.test(id)) servers.add(id.split('.')[1]!)
  }
  if (servers.size === 0) return definition.allowedTools
  await gateway.ready?.([...servers])
  return resolveMcpToolIds(definition, gateway.list())
}

export async function scopedToolIds(
  host: {
    resolveToolIds?(definition: NonPipelineAgentDefinition): Promise<readonly string[]>
    skillRuntimeOf(): SkillRuntime
  },
  definition: NonPipelineAgentDefinition,
  skills: LoadedSkill[]
) {
  const baseTools = (await host.resolveToolIds?.(definition)) ?? definition.allowedTools
  const tools =
    skills.length === 0
      ? baseTools
      : host.skillRuntimeOf().effectiveTools({ ...definition, allowedTools: baseTools }, skills)
  return { tools, emptyScope: baseTools.length > 0 && tools.length === 0 }
}
