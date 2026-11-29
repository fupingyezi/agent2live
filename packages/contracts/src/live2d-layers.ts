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
