import type { AgentDefinition } from '@agent2live/agent-runtime'
import { live2dLayerAgentDefinitions } from './layers/agent-definitions'
import { live2dPreparationAgentDefinitions } from './preparation/agent-definitions'
import { live2dRigAgentDefinitions } from './rig/agent-definitions'

/**
 * 域级清单：图层、准备与绑定三个功能区的定义。
 * 领域注册与提示词检查共用这一份，新增功能区的定义只需在下面追加一行。
 */
export const live2dAgentDefinitions: readonly AgentDefinition[] = [
  ...live2dPreparationAgentDefinitions,
  ...live2dLayerAgentDefinitions,
  ...live2dRigAgentDefinitions
]
