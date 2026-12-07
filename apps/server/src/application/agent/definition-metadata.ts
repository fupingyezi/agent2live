import type { AgentDefinitionDebugDto } from '@agent2live/contracts'
import type { AgentDefinition, ToolSideEffect } from '@agent2live/agent-runtime'

const INTERNAL_DEFINITION_IDS = new Set(['agent.session.compact'])

export function createAgentDefinitionDebugMetadata(
  definitions: readonly AgentDefinition[],
  sideEffectOf: (toolId: string) => ToolSideEffect | null
): AgentDefinitionDebugDto[] {
  return definitions
    .map((definition) => ({
      id: definition.id,
      version: definition.version,
      // 调试面板仍按执行引擎展示：kind 是角色，executionMode 是它选定的引擎。
      executionMode: definition.kind === 'workflow' ? ('tool_workflow' as const) : ('model' as const),
      systemPolicy: definition.systemPolicy,
      allowedTools: [...definition.allowedTools],
      toolSideEffects: definition.allowedTools.map((toolId) => ({
        toolId,
        sideEffect: sideEffectOf(toolId)
      })),
      proposalSchema: definition.proposalSchema,
      ambiguityPolicy: definition.ambiguityPolicy,
      projection:
        definition.projection === null
          ? null
          : { id: definition.projection.id, version: definition.projection.version },
      limits: {
        maxWallTimeMs: definition.limits.maxWallTimeMs,
        ...(definition.limits.softStopWallTimeRatio === undefined
          ? {}
          : { softStopWallTimeRatio: definition.limits.softStopWallTimeRatio }),
        ...(definition.limits.softStopTokens === undefined
          ? {}
          : { softStopTokens: definition.limits.softStopTokens }),
        ...(definition.limits.contextBudgetTokens === undefined
          ? {}
          : { contextBudgetTokens: definition.limits.contextBudgetTokens }),
        ...(definition.limits.approvalTimeoutMs === undefined
          ? {}
          : { approvalTimeoutMs: definition.limits.approvalTimeoutMs }),
        ...(definition.limits.costBudget === undefined
          ? {}
          : {
              costBudget: {
                meter: definition.limits.costBudget.meter,
                limit: definition.limits.costBudget.limit
              }
            })
      },
      internal: INTERNAL_DEFINITION_IDS.has(definition.id)
    }))
    .sort((left, right) => `${left.id}@${left.version}`.localeCompare(`${right.id}@${right.version}`))
}
