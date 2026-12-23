import {
  getFixedProviderPreset,
  providerConfigSchema,
  type FixedProviderPreset,
  type ProviderConfig,
  type ProviderModelProfile,
  type ProviderPresetId
} from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'

export interface ProviderCatalogRow {
  id: string
  kind: 'chat' | 'image'
  adapter: 'openai-compatible' | 'seedream' | 'mock'
  base_url: string | null
  preset_id: ProviderPresetId | null
  config_json: string
}

export interface ConnectionCatalog {
  models: ProviderModelProfile[]
  modelsRefreshedAt: number | null
  defaultModelId: string | null
}

/** 只有持久化的预设分类决定固定目录；自定义与旧连接不按 Base URL 推断预设。 */
export function presetOfRow(row: Pick<ProviderCatalogRow, 'preset_id'>): FixedProviderPreset | null {
  if (row.preset_id === null || row.preset_id === 'custom') return null
  return getFixedProviderPreset(row.preset_id)
}

/** 严格解析持久化目录；损坏配置显式失败，不会回退到旧字段或默认模型。 */
export function parseProviderConfig(configJson: string): ProviderConfig {
  let raw: unknown
  try {
    raw = JSON.parse(configJson)
  } catch {
    throw new AppError('SYS_INTERNAL', { reason: 'provider config is not valid JSON' })
  }
  const parsed = providerConfigSchema.safeParse(raw)
  if (!parsed.success) {
    throw new AppError('SYS_INTERNAL', { reason: 'provider config is malformed' })
  }
  return parsed.data
}

/** 固定预设的产品模型始终可用，连接里额外保存的模型按顺序保留在后面。 */
export function mergePresetModels(
  presetId: ProviderPresetId | null,
  stored: ProviderModelProfile[]
): ProviderModelProfile[] {
  if (presetId === null || presetId === 'custom') return stored
  const preset = getFixedProviderPreset(presetId)
  if (!preset) return stored
  const presetIds = new Set(preset.presetModels.map((model) => model.id))
  const extras = stored.filter((model) => !presetIds.has(model.id))
  return [...preset.presetModels, ...extras]
}

/** 目录与默认选择的唯一读取入口。 */
export function readConnectionCatalog(row: ProviderCatalogRow): ConnectionCatalog {
  const config = parseProviderConfig(row.config_json)
  const models = mergePresetModels(row.preset_id, config.models)
  const defaultModelId =
    config.defaultModelId !== null && models.some((model) => model.id === config.defaultModelId)
      ? config.defaultModelId
      : null
  return { models, modelsRefreshedAt: config.modelsRefreshedAt, defaultModelId }
}

/** 按目标模型类型选择默认模型；存储的默认模型不符合目标时退回目录中的第一个候选。 */
export function selectCatalogModel(
  models: ProviderModelProfile[],
  defaultModelId: string | null,
  kind: 'chat' | 'image',
  options: { requireVision?: boolean } = {}
): ProviderModelProfile | null {
  const candidates = models.filter((model) => model.kind === kind)
  const eligible = options.requireVision
    ? candidates.filter((model) => model.capabilities.chat?.supportsVision === true)
    : candidates
  return eligible.find((model) => model.id === defaultModelId) ?? eligible[0] ?? null
}
