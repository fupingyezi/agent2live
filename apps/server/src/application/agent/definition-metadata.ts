import type { AgentDefinitionDebugDto } from '@agent2live/contracts'
import { resolveMcpToolIds, type AgentDefinition, type ToolSideEffect } from '@agent2live/agent-runtime'

const INTERNAL_DEFINITION_IDS = new Set(['agent.session.compact'])

export function createAgentDefinitionDebugMetadata(
  definitions: readonly AgentDefinition[],
  sideEffectOf: (toolId: string) => ToolSideEffect | null,
  handles: readonly { id: string }[] = []
): AgentDefinitionDebugDto[] {
  return definitions
    .map((definition) => {
      const limits = {
        ...(definition.limits.tokenBudget === undefined
          ? {}
          : { tokenBudget: definition.limits.tokenBudget }),
        ...(definition.limits.contextBudgetTokens === undefined
          ? {}
          : { contextBudgetTokens: definition.limits.contextBudgetTokens }),
        ...(definition.limits.approvalTimeoutMs === undefined
          ? {}
          : { approvalTimeoutMs: definition.limits.approvalTimeoutMs })
      }
      if (definition.kind === 'pipeline') {
        return {
          id: definition.id,
          version: definition.version,
          executionMode: 'pipeline' as const,
          systemPrompt: '',
          allowedTools: [],
          toolSideEffects: [],
          proposalSchema: definition.proposalSchema,
          ambiguityHandling: 'fail_with_questions' as const,
          projection: null,
          limits,
          internal: INTERNAL_DEFINITION_IDS.has(definition.id)
        }
      }
      const allowedTools = resolveMcpToolIds(definition, handles)
      return {
        id: definition.id,
        version: definition.version,
        // 调试面板仍按执行引擎展示：kind 是角色，executionMode 是它选定的引擎。
        executionMode: definition.kind === 'workflow' ? ('tool_workflow' as const) : ('model' as const),
        systemPrompt: definition.systemPrompt,
        allowedTools: [...allowedTools],
        toolSideEffects: allowedTools.map((toolId) => ({
          toolId,
          sideEffect: sideEffectOf(toolId)
        })),
        proposalSchema: definition.proposalSchema,
        ambiguityHandling: definition.ambiguityHandling,
        projection:
          definition.projection === null
            ? null
            : { id: definition.projection.id, version: definition.projection.version },
        limits,
        internal: INTERNAL_DEFINITION_IDS.has(definition.id)
      }
    })
    .sort((left, right) => `${left.id}@${left.version}`.localeCompare(`${right.id}@${right.version}`))
}
