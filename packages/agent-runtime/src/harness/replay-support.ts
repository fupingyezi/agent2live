import {
  AgentRuntimeError,
  type AgentMessage,
  type MediaResolver,
  type PersistedAgentEvent
} from '../contracts'

/** checkpoint 是恢复的唯一入口；只有带 baseHashes 的记录才参与重验，未知结构视为无记录。 */
export function checkpointBaseHashes(event: PersistedAgentEvent): Record<string, string> | null {
  if (event.kind !== 'checkpoint') return null
  if (typeof event.payload !== 'object' || event.payload === null) return null
  const candidate = (event.payload as { baseHashes?: unknown }).baseHashes
  if (typeof candidate !== 'object' || candidate === null) return null
  const entries = Object.entries(candidate)
  if (!entries.every(([, value]) => typeof value === 'string')) return null
  return candidate as Record<string, string>
}

/**
 * 事件流只保留图片资产引用；恢复时按 assetId 重新解析字节。hash 与媒体类型必须与记录一致，
 * 否则重建出的消息序列化结果会与持久 hash 分叉。失败只记录 reason 与 assetId，不展开解析器的
 * 底层错误细节。
 */
export async function resolveHistoryMedia(
  history: AgentMessage[],
  media: MediaResolver
): Promise<AgentMessage[]> {
  return Promise.all(
    history.map(async (message) => {
      if (!message.images || message.images.length === 0) return message
      const images = await Promise.all(
        message.images.map(async (reference) => {
          const resolved = await media.resolve(reference.assetId)
          if (resolved.hash !== reference.hash || resolved.mimeType !== reference.mimeType) {
            throw new AgentRuntimeError('AGENT_REPLAY_INVALID', {
              reason: 'IMAGE_REFERENCE_MISMATCH',
              assetId: reference.assetId
            })
          }
          return resolved
        })
      )
      return { ...message, images }
    })
  )
}
