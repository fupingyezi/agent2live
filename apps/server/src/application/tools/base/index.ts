import {
  HARNESS_BUILTIN_TOOL_IDS,
  createSandboxTools,
  createBashTool,
  type ShellExecutor,
  type SandboxBackend,
  type ToolHandle
} from '@agent2live/agent-runtime'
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
  return [...HARNESS_BUILTIN_TOOL_IDS, ...handles.map((tool) => tool.id)]
}

export { createWebResearch } from '../web'
