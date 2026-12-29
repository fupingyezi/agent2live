import {
  HARNESS_BUILTIN_TOOL_IDS,
  createBashTool,
  type ShellExecutor,
  type ToolHandle
} from '@agent2live/agent-runtime'
import { type SandboxBackend } from '../../sandbox/backend'
import { createSandboxTools } from '../../sandbox/tool'
import { CORE_TOOLS } from '../basic-tools'
import { createFileTools } from '../files'
import { createUserTaskTools } from '../user-task-tools'

interface BaseToolDependencies {
  files: Parameters<typeof createFileTools>[0]
  tasks: Parameters<typeof createUserTaskTools>[0]
  web: readonly ToolHandle[]
  shell: ShellExecutor
}

/** 宿主共享基础工具出口，运行时提供的保留工具不在这里实例化。 */
export function getAllBaseTools(sandbox: SandboxBackend, deps?: BaseToolDependencies): readonly ToolHandle[] {
  const base = [...CORE_TOOLS.map(({ handle }) => handle), ...createSandboxTools(sandbox)]
  if (!deps) return base
  return [
    ...base,
    ...createFileTools(deps.files),
    ...deps.web,
    ...createUserTaskTools(deps.tasks),
    createBashTool(deps.shell)
  ]
}

export function getHostToolIds(handles: readonly ToolHandle[]): string[] {
  const ids = new Set<string>(HARNESS_BUILTIN_TOOL_IDS)
  for (const tool of handles) {
    if (ids.has(tool.id)) throw new Error(`duplicate agent tool id: ${tool.id}`)
    ids.add(tool.id)
  }
  return [...ids]
}

export { createWebResearch } from '../web'
