/**
 * 绑定文档的模型可见摘要：参数、部件、图层兼容性与校验结论，全部有界。
 * 工具 `rig.read_state` 的输出模式就来自这里；渲染候选预览的部分在 `preview-adapter`。
 */
import { z } from 'zod'
import { LIVE2D_RIG_MAX_DEFORMERS, validateRigDocument } from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'
import type { Live2DDocumentService } from '../documents'
import { rigMeshSchema } from './mesh-bindings'
import { layerItemsOf, parseRigState } from './document'

const entityIdSchema = z.string().min(1).max(64)

const hashSchema = z.string().regex(/^[0-9a-f]{64}$/)

export const rigStateSummarySchema = z
  .object({
    schemaVersion: z.literal('live2d-rig-summary/1'),
    documentId: entityIdSchema,
    needsRebind: z.boolean(),
    sourceLayerContentHash: hashSchema.nullable(),
    binderStateAssetId: entityIdSchema.nullable(),
    parameterCount: z.number().int().nonnegative(),
    partCount: z.number().int().nonnegative(),
    deformerCount: z.number().int().nonnegative(),
    physicsPresent: z.boolean(),
    meshes: z.array(rigMeshSchema).max(4096).optional(),
    deformers: z.array(z.record(z.string(), z.unknown())).max(LIVE2D_RIG_MAX_DEFORMERS),
    physics: z.record(z.string(), z.unknown()).nullable(),
    parameters: z
      .array(
        z
          .object({
            id: entityIdSchema,
            min: z.number(),
            max: z.number(),
            defaultValue: z.number()
          })
          .strict()
      )
      .max(256),
    parts: z
      .array(
        z
          .object({
            id: entityIdSchema,
            layerIds: z.array(entityIdSchema).max(256),
            parentId: entityIdSchema.nullable()
          })
          .strict()
      )
      .max(256),
    layerCompatibility: z
      .object({
        layerDocumentId: entityIdSchema,
        layerContentHash: hashSchema,
        boundLayerContentHash: hashSchema.nullable(),
        inSync: z.boolean(),
        referencedLayerIds: z.array(entityIdSchema).max(512),
        unknownLayerIds: z.array(entityIdSchema).max(512)
      })
      .strict(),
    validation: z
      .object({
        passed: z.boolean(),
        blockers: z.array(z.string().max(200)).max(512),
        warnings: z.array(z.string().max(200)).max(512)
      })
      .strict()
  })
  .strict()

export type RigStateSummary = z.infer<typeof rigStateSummarySchema>

export interface RigStateInput {
  documentId: string
}

/** 摘要同时给出绑定依赖与图层兼容性，模型无需读取完整文档即可判断能否安全编辑。 */
export function readRigStateSummary(
  documents: Pick<Live2DDocumentService, 'get' | 'listVersionDocuments'>,
  input: RigStateInput
): RigStateSummary {
  const document = documents.get(input.documentId)
  if (document.kind !== 'rig') {
    throw new AppError('REQUEST_INVALID', { reason: 'rig.read_state requires a rig document' })
  }
  const state = parseRigState(document)
  const { layerDocument, layerItems } = layerItemsOf(documents, document.live2dProjectVersionId)
  const validation = validateRigDocument(state, layerItems)
  const known = new Set(layerItems.map((item) => item.id))
  const referenced = [...new Set(state.parts.flatMap((part) => part.layerIds))]
  return {
    schemaVersion: 'live2d-rig-summary/1',
    documentId: document.id,
    needsRebind: state.needsRebind,
    sourceLayerContentHash: state.sourceLayerContentHash,
    binderStateAssetId: state.binderStateAssetId,
    parameterCount: state.parameters.length,
    partCount: state.parts.length,
    deformerCount: state.deformers.length,
    physicsPresent: state.physics !== null,
    deformers: state.deformers.map((deformer) => ({ ...deformer })),
    physics: state.physics === null ? null : { ...state.physics },
    parameters: state.parameters.map((parameter) => ({ ...parameter })),
    parts: state.parts.map((part) => ({
      id: part.id,
      layerIds: [...part.layerIds],
      parentId: part.parentId
    })),
    layerCompatibility: {
      layerDocumentId: layerDocument.id,
      layerContentHash: layerDocument.contentHash,
      boundLayerContentHash: state.sourceLayerContentHash,
      inSync: !state.needsRebind && state.sourceLayerContentHash === layerDocument.contentHash,
      referencedLayerIds: referenced,
      unknownLayerIds: referenced.filter((layerId) => !known.has(layerId))
    },
    validation
  }
}
