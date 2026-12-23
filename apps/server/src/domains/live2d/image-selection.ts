import type { ProviderConnectionDto, ProviderModelSelection } from '@agent2live/contracts'
import { AppError } from '../../platform/errors'
import type { ProviderConnectionService } from '../provider'

type ImageConnections = Pick<ProviderConnectionService, 'list' | 'resolveModel'>

/** 连接保存了默认模型时优先使用它，避免在目录里漂移到未配置的图像模型。 */
function configuredImageModel(connection: ProviderConnectionDto): string | undefined {
  if (connection.model !== null) {
    const model = connection.models.find((candidate) => candidate.id === connection.model)
    if (model?.kind === 'image') return connection.model
  }
  return connection.models.find((candidate) => candidate.kind === 'image')?.id
}

/** 图像 Provider 选择与聊天 Provider 解耦：启用连接没有图像模型时继续尝试下一个。 */
export function requireImageSelection(connections: ImageConnections): ProviderModelSelection {
  for (const connection of connections.list()) {
    if (!connection.enabled) continue
    try {
      return connections.resolveModel(connection.id, 'image', configuredImageModel(connection))
    } catch {
      // 没有图像模型的连接不参与选择。
    }
  }
  throw new AppError('LIVE2D_AUDIT_PROVIDER_UNAVAILABLE', { reason: 'NO_IMAGE_PROVIDER' })
}

/** 第一个启用且带聊天模型的连接即聊天运行的默认选择。 */
export function resolveChatSelection(
  connections: Pick<ProviderConnectionService, 'list' | 'resolveModel'>
): ProviderModelSelection | null {
  for (const connection of connections.list()) {
    if (!connection.enabled) continue
    try {
      return connections.resolveModel(connection.id, 'chat')
    } catch {
      // 没有聊天模型的连接不参与选择；继续尝试下一个启用连接。
    }
  }
  return null
}

const FULL_BODY_SIZE_PREFERENCE = ['1584x2816', '1024x1792', '1024x1536', '1344x1792']

const COMPACT_SIZE_PREFERENCE = ['512x896', '1024x1792', '1024x1536', '1344x1792']

/**
 * 角色板始终是竖版主视图。优先使用连接声明的推荐尺寸，
 * 缺少匹配项时取第一个竖版尺寸，最后才退回旧尺寸。
 */
export function portraitImageSize(
  selection: ProviderModelSelection,
  bodyRange: 'full_body' | 'other'
): string {
  const sizes = selection.capabilities.image?.sizes ?? []
  const preference = bodyRange === 'full_body' ? FULL_BODY_SIZE_PREFERENCE : COMPACT_SIZE_PREFERENCE
  const preferred = preference.find((size) => sizes.includes(size))
  if (preferred !== undefined) return preferred
  const portrait = sizes.find((size) => {
    const match = /^(\d{2,5})x(\d{2,5})$/.exec(size)
    return match !== null && Number(match[2]) > Number(match[1])
  })
  return portrait ?? sizes[0] ?? (bodyRange === 'full_body' ? '1024x1792' : '512x896')
}
