import type { ArtifactStore } from '../ports/runtime'
import { AgentRuntimeError } from '../agent/errors'
import type { LoadedSkill } from '../skills/types'
import type { SkillRuntime } from '../skills/runtime'
import { createSkillReadInstructionsTool, createSkillReadReferenceTool } from '../skills/tool'
import { createArtifactReadTool } from './artifact'
import { createToolResultReadTool, type ToolResultReader } from './tool-result'
import { toolSpecOfHandle, type ToolHandle, type ToolHook } from './definition'
import { createToolRegistry, type ToolRegistryOptions } from './registry'
import { HARNESS_BUILTIN_TOOL_IDS } from './builtin'
import { TOOL_RESULT_READ_TOOL_ID } from '../harness/tool-exposure'

interface AssembleToolPoolInput {
  handles: readonly ToolHandle[]
  allowedTools: readonly string[]
  hooks: readonly ToolHook[]
  options: ToolRegistryOptions
  artifacts: ArtifactStore | undefined
  skills: readonly LoadedSkill[]
  skillRuntime(): SkillRuntime
  readResult: ToolResultReader['read']
  askUser: (() => ToolHandle) | undefined
}

function selectHostTools(
  handles: readonly ToolHandle[],
  eligible: (id: string) => boolean,
  unavailableIds: Set<string>
): Map<string, ToolHandle> {
  const selected = new Map<string, ToolHandle>()
  const seen = new Set<string>(HARNESS_BUILTIN_TOOL_IDS)
  for (const handle of handles) {
    if (!toolSpecOfHandle(handle)) throw new AgentRuntimeError('TOOL_HANDLE_INVALID')
    if (seen.has(handle.id)) throw new AgentRuntimeError('TOOL_DUPLICATE', { tool: handle.id })
    seen.add(handle.id)
    if (!eligible(handle.id)) {
      unavailableIds.add(handle.id)
      continue
    }
    selected.set(handle.id, handle)
  }
  return selected
}

/** 运行工具入口：候选来源、内置运行工具和权限过滤只在此装配。 */
export function assembleToolPool(input: AssembleToolPoolInput) {
  const unavailableIds = new Set<string>()
  const registry = createToolRegistry(input.hooks, { ...input.options, unavailableIds })
  const allowed = new Set(input.allowedTools)
  const eligible = (id: string) => allowed.has(id) && input.options.isEnabled?.(id) !== false
  const selected = selectHostTools(input.handles, eligible, unavailableIds)
  function provide(id: string, factory: () => ToolHandle) {
    if (eligible(id) && !selected.has(id)) selected.set(id, factory())
  }
  if (input.artifacts) {
    const artifacts = input.artifacts
    if (!eligible('artifact.read')) unavailableIds.add('artifact.read')
    provide('artifact.read', () => createArtifactReadTool(artifacts))
  }
  provide(TOOL_RESULT_READ_TOOL_ID, () => createToolResultReadTool({ read: input.readResult }))
  if (input.skills.length > 0) {
    provide('skill.read_reference', () => createSkillReadReferenceTool(input.skillRuntime(), input.skills))
    provide('skill.read_instructions', () =>
      createSkillReadInstructionsTool(input.skillRuntime(), input.skills)
    )
  }
  if (input.askUser) provide('agent.ask_user', input.askUser)
  for (const handle of selected.values()) registry.register(handle)
  return registry
}
