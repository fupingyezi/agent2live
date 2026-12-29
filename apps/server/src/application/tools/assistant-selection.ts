import { toolSettingSchema, type ToolSetting } from '@agent2live/contracts'
import { coreAgentDefinitions } from '../agent/catalog'
import { artworkAgentDefinitions } from '../../domains/artwork'
import { live2dAgentDefinitions } from '../../domains/live2d'
import { petAgentDefinitions } from '../../domains/pet'
import { TOOL_IDS_BY_FEATURE } from '../../platform/agent/tool-selection'

const definitions = [
  ...coreAgentDefinitions,
  ...artworkAgentDefinitions,
  ...live2dAgentDefinitions,
  ...petAgentDefinitions
]

export function declaredToolIds(definitionId: string): readonly string[] {
  const definition = definitions.find((entry) => entry.id === definitionId)
  return definition && definition.kind !== 'pipeline' ? definition.allowedTools : []
}

/** 从生产定义白名单派生设置功能，契约包只保留可序列化的数据类型。 */
function assistantFeatures(): Readonly<Record<ToolSetting['assistant'], readonly ToolSetting['feature'][]>> {
  const features = Object.keys(TOOL_IDS_BY_FEATURE) as ToolSetting['feature'][]
  return Object.fromEntries(
    toolSettingSchema.shape.assistant.options.map((id) => {
      const definition = definitions.find((entry) => entry.id === id)
      if (!definition || definition.kind === 'pipeline')
        throw new Error(`missing assistant definition: ${id}`)
      return [
        id,
        features.filter((feature) =>
          TOOL_IDS_BY_FEATURE[feature].some((toolId) => definition.allowedTools.includes(toolId))
        )
      ]
    })
  ) as Record<ToolSetting['assistant'], ToolSetting['feature'][]>
}

export const assistantTools = assistantFeatures()
