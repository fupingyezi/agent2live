/**
 * 绑定文档的读取口径：绑定工具与状态摘要都要把文档 state 解析成绑定状态，
 * 两份实现容易各改一半，所以读法只留在这里。
 */
import {
  live2dLayerDocumentStateSchema,
  live2dRigDocumentStateSchema,
  type Live2DDocumentDto,
  type Live2DLayerDocumentItem,
  type Live2DRigDocumentState
} from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'
import type { Live2DDocumentService } from '../documents'

export function parseRigState(document: Live2DDocumentDto): Live2DRigDocumentState {
  const parsed = live2dRigDocumentStateSchema.safeParse(document.state)
  if (!parsed.success) {
    throw new AppError('REQUEST_INVALID', { reason: 'rig document has no valid rig state' })
  }
  return parsed.data
}

/** 绑定文档所属版本里的图层文档；绑定与预览都要用它校验图层引用。 */
export function layerItemsOf(
  documents: Pick<Live2DDocumentService, 'listVersionDocuments'>,
  versionId: string
): {
  layerDocument: Live2DDocumentDto
  layerItems: Live2DLayerDocumentItem[]
} {
  const layerDocument = documents
    .listVersionDocuments(versionId)
    .find((document) => document.kind === 'layers')
  if (!layerDocument) {
    throw new AppError('REQUEST_INVALID', { reason: 'rig document has no layer document' })
  }
  const parsed = live2dLayerDocumentStateSchema.safeParse(layerDocument.state)
  if (!parsed.success) {
    throw new AppError('REQUEST_INVALID', { reason: 'layer document has no valid layer state' })
  }
  return { layerDocument, layerItems: parsed.data.items }
}
