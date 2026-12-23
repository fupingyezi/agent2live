import {
  FIXED_PROVIDER_PRESETS,
  getFixedProviderPreset,
  type ProviderModelProfile,
  type ProviderPresetId
} from '@agent2live/contracts/provider-catalog'
import { SEEDREAM_CAPABILITIES, TEXT_CHAT_CAPABILITIES } from '@agent2live/contracts/capabilities'
import {
  connectionDisplayName,
  connectionModels,
  findDefaultTextSelection,
  findDefaultVisionSelection,
  preferredModel,
  presetIdForConnection
} from '@renderer/shared'
import type { ProviderConnectionDto } from '@studio/api'

export { FIXED_PROVIDER_PRESETS, getFixedProviderPreset }
export {
  connectionDisplayName,
  connectionModels,
  findDefaultTextSelection,
  findDefaultVisionSelection,
  preferredModel,
  presetIdForConnection
}
export type { ProviderModelProfile, ProviderPresetId }

export interface ProviderConnectionFormValues {
  presetId: ProviderPresetId
  label: string
  baseUrl: string
  kind: 'chat' | 'image'
  adapter: 'openai-compatible' | 'seedream' | 'mock'
  /** 固定预设或已拉取目录中选中的默认模型。 */
  defaultModelId: string
  /** 自定义供应商且没有模型目录时手填的模型名。 */
  customModelId: string
  apiKey: string
  enabled: boolean
}

export function selectedModelId(values: ProviderConnectionFormValues): string {
  return values.defaultModelId.trim() || values.customModelId.trim()
}

export function presetModelsFor(presetId: ProviderPresetId): ProviderModelProfile[] {
  const preset = presetId === 'custom' ? null : getFixedProviderPreset(presetId)
  return preset ? preset.presetModels : []
}

export function initialProviderConnectionValues(presetId: ProviderPresetId): ProviderConnectionFormValues {
  const preset = presetId === 'custom' ? null : getFixedProviderPreset(presetId)
  return {
    presetId,
    label: preset?.name ?? '自定义',
    baseUrl: preset?.baseUrl ?? '',
    kind: 'chat',
    adapter: 'openai-compatible',
    defaultModelId: preset?.presetModels[0]?.id ?? '',
    customModelId: '',
    apiKey: '',
    enabled: true
  }
}

export function modelsForConnectionKind(
  models: ProviderModelProfile[],
  kind: 'chat' | 'image'
): ProviderModelProfile[] {
  return models.filter((model) => model.kind === kind)
}

export function connectionModelCounts(connection: ProviderConnectionDto): {
  chat: number
  vision: number
  image: number
} {
  let chat = 0
  let vision = 0
  let image = 0
  for (const model of connection.models) {
    if (model.kind === 'image') {
      image += 1
      continue
    }
    chat += 1
    if (model.capabilities.chat?.supportsVision === true) vision += 1
  }
  return { chat, vision, image }
}

export function modelKindLabel(model: ProviderModelProfile): string {
  if (model.kind === 'image') return '生图'
  return model.capabilities.chat?.supportsVision === true ? '对话 · 视觉' : '对话'
}

export function modelOptionLabel(model: ProviderModelProfile): string {
  return `${model.name ?? model.id}（${modelKindLabel(model)}）`
}

export function customModelProfile(values: ProviderConnectionFormValues): ProviderModelProfile {
  const id = values.customModelId.trim()
  if (!id) throw new Error('MODEL_REQUIRED')
  return {
    id,
    name: null,
    kind: values.kind,
    adapter: values.adapter,
    capabilities: values.kind === 'image' ? SEEDREAM_CAPABILITIES : TEXT_CHAT_CAPABILITIES
  }
}
