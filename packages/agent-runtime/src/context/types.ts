export interface ContextSection {
  id: string
  kind: 'summary' | 'sampled'
  text: string
  /** 仅用于占用归因，不渲染、不进入投影 hash 或持久记录。 */
  diagnostic?: {
    records: number
    historyItems?: Array<{ role: 'system' | 'user' | 'assistant'; text: string }>
  }
  media?: Array<{ assetId: string; mimeType: 'image/png' | 'image/jpeg' | 'image/webp' }>
}

/** 单次投影截断的审计记录；字节数是该节 JSON 文本在丢弃媒体引用前后的 UTF-8 大小。 */
export interface ContextTruncation {
  sectionId: string
  reason: 'sampled_media_dropped' | 'history_trimmed'
  dropped: number
  beforeBytes: number
  afterBytes: number
}

export interface ProjectionInput {
  snapshot: unknown
  steers: readonly string[]
  injected: readonly string[]
}

/** 上下文投影：从业务快照派生出交给模型的上下文节，版本标识参与请求 hash。 */
export interface ContextProjection {
  id: string
  version: string
  project(input: ProjectionInput): ContextSection[]
}

/** 分项是总输入预算的组成，sections 则是 userTokens 内的非加和归因。 */
export interface ContextAccounting {
  systemTokens: number
  userTokens: number
  historyTokens: number
  mediaTokens: number
  toolTokens: number
  sections: Array<{ id: string; estimatedTokens: number; records?: number; potentialHistoryOverlap?: number }>
}
