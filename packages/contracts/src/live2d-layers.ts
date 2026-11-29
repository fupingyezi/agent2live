import { z } from 'zod'

/** 单次 PSD 导入最多描述 256 个图层（含组），与解析器上限保持一致。 */
export const PSD_IMPORT_MAX_LAYERS = 256

export const PSD_IMPORT_SCHEMA_VERSION = 'live2d-psd-import/1' as const

/** 图层类型只记录 PSD 能直接证明的差异，语义角色由后续候选审核判断。 */
export const PSD_LAYER_KINDS = ['raster', 'text', 'adjustment', 'group'] as const

export type PsdLayerKind = (typeof PSD_LAYER_KINDS)[number]

const entityIdSchema = z.string().min(1).max(64)
const layerNameSchema = z
  .string()
  .min(1)
  .max(255)
  .refine((name) => !name.includes('/') && !name.includes('\\') && !name.includes('\0'), {
    message: 'layer name must not contain a path separator'
  })

/** 坐标来自 PSD 图层矩形，可能为负；预览图坐标不由这些字段承担。 */
export const psdImportLayerSchema = z
  .object({
    id: z.string().min(1).max(32),
    name: layerNameSchema,
    kind: z.enum(PSD_LAYER_KINDS).optional(),
    visible: z.boolean(),
    opacity: z.number().min(0).max(1),
    blendMode: z.string().min(1).max(40),
    left: z.number().int(),
    top: z.number().int(),
    right: z.number().int(),
    bottom: z.number().int(),
    previewAssetId: entityIdSchema.optional()
  })
  .strict()
  .refine((layer) => layer.right >= layer.left && layer.bottom >= layer.top, {
    message: 'layer bounds must be ordered'
  })

export type PsdImportLayer = z.infer<typeof psdImportLayerSchema>

/** 导入元数据只保存解析器实际产出的图层事实和预览资产引用。 */
export const psdImportMetadataSchema = z
  .object({
    schemaVersion: z.literal(PSD_IMPORT_SCHEMA_VERSION),
    originalName: z.string().min(1).max(255),
    layers: z.array(psdImportLayerSchema).min(1).max(PSD_IMPORT_MAX_LAYERS),
    compositePreviewAssetId: entityIdSchema.optional()
  })
  .strict()

export type PsdImportMetadata = z.infer<typeof psdImportMetadataSchema>

export interface PsdAssetDto {
  id: string
  sha256: string
  byteSize: number
  width: number
  height: number
  layerCount: number
  metadata: PsdImportMetadata
  createdAt: number
}

export const LIVE2D_LAYER_DOCUMENT_SCHEMA = 'live2d-layer-document/1' as const

/** 图层语义角色覆盖 Live2D 绑定与表情需要的主要部件；未识别的图层归入 other。 */
export const LAYER_ROLES = [
  'body',
  'face',
  'hair_front',
  'hair_back',
  'eyes',
  'mouth',
  'arms',
  'legs',
  'clothes',
  'other'
] as const

export type Live2DLayerRole = (typeof LAYER_ROLES)[number]

/** 身体、脸、眼睛与嘴是绑定和表情的最小语义集合；头发、四肢与服装允许后补。 */
export const REQUIRED_LAYER_ROLES = ['body', 'face', 'eyes', 'mouth'] as const

export type RequiredLive2DLayerRole = (typeof REQUIRED_LAYER_ROLES)[number]

export const LIVE2D_LAYER_DOCUMENT_SOURCE_KINDS = ['psd_import', 'see_through'] as const

export type Live2DLayerDocumentSourceKind = (typeof LIVE2D_LAYER_DOCUMENT_SOURCE_KINDS)[number]

const layerDocumentIdSchema = z.string().min(1).max(64)

const layerValidationMessageSchema = z.string().min(1).max(200)

const layerBboxSchema = z
  .tuple([z.number().int(), z.number().int(), z.number().int(), z.number().int()])
  .refine((bbox) => bbox[2] >= bbox[0] && bbox[3] >= bbox[1], {
    message: 'layer bbox must be ordered'
  })

/** 单个图层条目来自解析结果；坐标保留 PSD 原点和负偏移，不做画布归一化。 */
export const live2dLayerDocumentItemSchema = z
  .object({
    id: layerDocumentIdSchema,
    name: z.string().min(1).max(255),
    role: z.enum(LAYER_ROLES),
    bbox: layerBboxSchema,
    visible: z.boolean(),
    opacity: z.number().min(0).max(1),
    blendMode: z.string().min(1).max(40),
    previewAssetId: layerDocumentIdSchema,
    locked: z.boolean()
  })
  .strict()

export type Live2DLayerDocumentItem = z.infer<typeof live2dLayerDocumentItemSchema>

const live2dLayerDocumentValidationSchema = z
  .object({
    passed: z.boolean(),
    blockers: z.array(layerValidationMessageSchema).max(PSD_IMPORT_MAX_LAYERS * 2),
    warnings: z.array(layerValidationMessageSchema).max(PSD_IMPORT_MAX_LAYERS * 2)
  })
  .strict()

function refineUniqueLayerIds(items: readonly { id: string }[], ctx: z.RefinementCtx): void {
  const seen = new Set<string>()
  for (const [index, item] of items.entries()) {
    if (seen.has(item.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'duplicate layer document item id',
        path: ['items', index, 'id']
      })
    }
    seen.add(item.id)
  }
}

/** 图层文档状态既是导入运行的结构化输出，也是用户接受后才写入的可编辑文档内容。 */
export const live2dLayerDocumentStateSchema = z
  .object({
    schema: z.literal(LIVE2D_LAYER_DOCUMENT_SCHEMA),
    sourceKind: z.enum(LIVE2D_LAYER_DOCUMENT_SOURCE_KINDS),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    bindingReadyPsdAssetId: layerDocumentIdSchema,
    items: z.array(live2dLayerDocumentItemSchema).min(1).max(PSD_IMPORT_MAX_LAYERS),
    validation: live2dLayerDocumentValidationSchema
  })
  .strict()
  .superRefine((value, ctx) => refineUniqueLayerIds(value.items, ctx))

export type Live2DLayerDocumentState = z.infer<typeof live2dLayerDocumentStateSchema>
