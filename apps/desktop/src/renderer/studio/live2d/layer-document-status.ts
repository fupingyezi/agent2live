import { live2dLayerDocumentStateSchema, type Live2DLayerDocumentState } from '@agent2live/contracts'
import type { Live2DDocumentDto } from './api/types'

export type LayerDocumentReading =
  | { status: 'missing' }
  | { status: 'empty'; document: Live2DDocumentDto }
  | { status: 'invalid'; document: Live2DDocumentDto }
  | { status: 'ready'; document: Live2DDocumentDto; state: Live2DLayerDocumentState }

/** 新版本先创建空文档；只有非空且无法解析的文档才属于错误态。 */
export function readLayerDocumentStatus(document: Live2DDocumentDto | null): LayerDocumentReading {
  if (document === null) return { status: 'missing' }
  const parsed = live2dLayerDocumentStateSchema.safeParse(document.state)
  if (parsed.success) return { status: 'ready', document, state: parsed.data }
  if (Object.keys(document.state).length === 0) return { status: 'empty', document }
  return { status: 'invalid', document }
}
