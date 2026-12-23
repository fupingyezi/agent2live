import {
  getFixedProviderPreset,
  type ProviderModelProfile,
  type ProviderPresetId
} from '@agent2live/contracts/provider-catalog'

export interface ProviderCatalogConnection {
  adapter: 'openai-compatible' | 'seedream' | 'mock'
  baseUrl: string | null
  presetId: ProviderPresetId | null
  defaultModelId: string | null
  enabled: boolean
  models: ProviderModelProfile[]
}

export interface ProviderSelection<T extends ProviderCatalogConnection> {
  connection: T
  model: ProviderModelProfile
}

export function connectionModels<T extends ProviderCatalogConnection>(
  connection: T,
  kind?: 'chat' | 'image'
): ProviderModelProfile[] {
  return kind ? connection.models.filter((model) => model.kind === kind) : connection.models
}

/** 连接展示名来自持久化预设分类、自定义端点主机或测试 Mock 适配器。 */
export function connectionDisplayName(
  connection: Pick<ProviderCatalogConnection, 'adapter' | 'baseUrl' | 'presetId'>
): string {
  if (connection.adapter === 'mock') return 'Mock'
  const preset =
    connection.presetId !== null && connection.presetId !== 'custom'
      ? getFixedProviderPreset(connection.presetId)
      : null
  if (preset) return preset.name
  try {
    const host = new URL(connection.baseUrl ?? '').host
    return host ? `自定义 · ${host}` : '自定义'
  } catch {
    return '自定义'
  }
}

/** 预设分类只读取连接持久化字段，不按 Base URL 把自定义连接推断成固定预设。 */
export function presetIdForConnection(
  connection: Pick<ProviderCatalogConnection, 'presetId'>
): ProviderPresetId | null {
  return connection.presetId
}

export function preferredModel<T extends ProviderCatalogConnection>(
  connection: T | null | undefined,
  kind: 'chat' | 'image',
  requireVision = false
): ProviderModelProfile | null {
  if (!connection) return null
  const models = connectionModels(connection, kind).filter(
    (model) => !requireVision || model.capabilities.chat?.supportsVision === true
  )
  return models.find((model) => model.id === connection.defaultModelId) ?? models[0] ?? null
}

/** 文本默认选择：优先连接默认模型，其次纯文本模型，最后任意 chat 模型。 */
export function findDefaultTextSelection<T extends ProviderCatalogConnection>(
  connections: T[]
): ProviderSelection<T> | null {
  const candidates = connections
    .filter((connection) => connection.enabled)
    .flatMap((connection) => connectionModels(connection, 'chat').map((model) => ({ connection, model })))
  const selected = candidates.find(({ connection, model }) => connection.defaultModelId === model.id)
  if (selected) return selected
  const textOnly = candidates.filter(({ model }) => model.capabilities.chat?.supportsVision !== true)
  const pool = textOnly.length > 0 ? textOnly : candidates
  return pool.find(({ connection }) => connection.baseUrl?.includes('api.deepseek.com')) ?? pool[0] ?? null
}

/** 视觉默认选择：优先连接默认模型，其次智谱优先，然后按目录顺序。 */
export function findDefaultVisionSelection<T extends ProviderCatalogConnection>(
  connections: T[]
): ProviderSelection<T> | null {
  const candidates = connections
    .filter((connection) => connection.enabled)
    .flatMap((connection) =>
      connectionModels(connection, 'chat')
        .filter((model) => model.capabilities.chat?.supportsVision === true)
        .map((model) => ({ connection, model }))
    )
  const selected = candidates.find(({ connection, model }) => connection.defaultModelId === model.id)
  if (selected) return selected
  return (
    candidates.find(({ connection }) => connection.baseUrl?.includes('open.bigmodel.cn')) ??
    candidates[0] ??
    null
  )
}
