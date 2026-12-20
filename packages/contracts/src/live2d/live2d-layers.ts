import { z } from 'zod'
import { agentRunStatusSchema } from '../agent/agent'
import { providerBaseUrlSchema, providerSecretRefSchema } from '../provider/provider-shared'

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
    previewAssetId: entityIdSchema.optional(),
    /** 解析时按图层包围盒尺寸落库的原生像素；空图层没有像素资产。 */
    pixelAssetId: entityIdSchema.optional()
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
    compositePreviewAssetId: entityIdSchema.optional(),
    /** 产出这份元数据的解析器版本；缺省表示初版解析器，重新导入时按新版本重建。 */
    parserVersion: z.number().int().positive().max(1000).optional()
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

/** 预览资产的坐标空间：layer 表示按图层包围盒尺寸存储，缺省表示整篇文档尺寸。 */
export const LIVE2D_LAYER_PREVIEW_SPACES = ['document', 'layer'] as const

export type Live2DLayerPreviewSpace = (typeof LIVE2D_LAYER_PREVIEW_SPACES)[number]

/** 图层来源类别：状态专用层默认隐藏，缺失层补层是正常中性层。 */
export const LIVE2D_LAYER_ITEM_SOURCE_KINDS = ['layer_state', 'missing_layer'] as const

export type Live2DLayerItemSourceKind = (typeof LIVE2D_LAYER_ITEM_SOURCE_KINDS)[number]

export const live2dLayerItemSourceSchema = z
  .object({
    kind: z.enum(LIVE2D_LAYER_ITEM_SOURCE_KINDS),
    referenceAssetIds: z.array(layerDocumentIdSchema).max(16).optional(),
    editRunId: layerDocumentIdSchema.optional()
  })
  .strict()

export type Live2DLayerItemSource = z.infer<typeof live2dLayerItemSourceSchema>

export const LIVE2D_LAYER_STATE_SOURCES = ['auto', 'agent', 'manual'] as const

export type Live2DLayerStateSource = (typeof LIVE2D_LAYER_STATE_SOURCES)[number]

/** 图层状态输入的公共部分；文档持久化状态额外要求来源与编辑运行。 */
export const live2dLayerStateInputSchema = z
  .object({
    id: layerDocumentIdSchema,
    label: z.string().min(1).max(80),
    showLayerIds: z.array(layerDocumentIdSchema).min(1).max(PSD_IMPORT_MAX_LAYERS),
    hideLayerIds: z.array(layerDocumentIdSchema).max(PSD_IMPORT_MAX_LAYERS)
  })
  .strict()

export type Live2DLayerStateInput = z.infer<typeof live2dLayerStateInputSchema>

export const live2dLayerStateSchema = live2dLayerStateInputSchema
  .extend({
    source: z.enum(LIVE2D_LAYER_STATE_SOURCES),
    editRunId: layerDocumentIdSchema
  })
  .strict()

export type Live2DLayerStateDefinition = z.infer<typeof live2dLayerStateSchema>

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
    locked: z.boolean(),
    /** 像素替换与选区结果是可选编辑产物；旧文档没有这两个字段仍然有效。 */
    pixelAssetId: layerDocumentIdSchema.optional(),
    selectionMaskAssetId: layerDocumentIdSchema.nullable().optional(),
    /** 补层或图层状态新增层的来源；旧文档不存在该字段。 */
    source: live2dLayerItemSourceSchema.optional()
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
    /** 旧文档没有该字段：它们的预览资产覆盖整篇文档，不能按图层原点裁切。 */
    previewSpace: z.enum(LIVE2D_LAYER_PREVIEW_SPACES).optional(),
    items: z.array(live2dLayerDocumentItemSchema).min(1).max(PSD_IMPORT_MAX_LAYERS),
    /** 已接受的图层状态；旧文档缺省为空。 */
    layerStates: z.array(live2dLayerStateSchema).max(64).optional(),
    validation: live2dLayerDocumentValidationSchema
  })
  .strict()
  .superRefine((value, ctx) => {
    refineUniqueLayerIds(value.items, ctx)
    refineLayerStates(value, ctx)
  })

export type Live2DLayerDocumentState = z.infer<typeof live2dLayerDocumentStateSchema>

function refineLayerStates(
  value: {
    items: readonly { id: string; source?: Live2DLayerItemSource | undefined }[]
    layerStates?: readonly Live2DLayerStateDefinition[] | undefined
  },
  ctx: z.RefinementCtx
): void {
  const states = value.layerStates ?? []
  if (states.length === 0) return
  const layerIds = new Set(value.items.map((item) => item.id))
  const stateOnlyLayerIds = new Set(
    value.items.filter((item) => item.source?.kind === 'layer_state').map((item) => item.id)
  )
  const seen = new Set<string>()
  for (const [index, state] of states.entries()) {
    if (seen.has(state.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'duplicate layer state id',
        path: ['layerStates', index, 'id']
      })
    }
    seen.add(state.id)
    const hidden = new Set(state.hideLayerIds)
    for (const layerId of state.showLayerIds) {
      if (!layerIds.has(layerId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `layer state show layer not found: ${layerId}`,
          path: ['layerStates', index, 'showLayerIds']
        })
      }
      if (hidden.has(layerId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `layer state shows and hides the same layer: ${layerId}`,
          path: ['layerStates', index, 'showLayerIds']
        })
      }
    }
    for (const layerId of state.hideLayerIds) {
      if (!layerIds.has(layerId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `layer state hide layer not found: ${layerId}`,
          path: ['layerStates', index, 'hideLayerIds']
        })
      } else if (stateOnlyLayerIds.has(layerId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `layer state cannot hide a state-only layer: ${layerId}`,
          path: ['layerStates', index, 'hideLayerIds']
        })
      }
    }
  }
}

/**
 * 预览状态的有效可见图层：中性态只显示 item.visible 且非状态专用层；
 * 选中状态时在中性态基础上按 hideLayerIds 隐藏、showLayerIds 显示。
 */
export function resolveLayerVisibility(
  state: {
    items: readonly Live2DLayerDocumentItem[]
    layerStates?: readonly Live2DLayerStateDefinition[] | undefined
  },
  activeLayerStateId: string | null
): ReadonlySet<string> {
  const states = state.layerStates ?? []
  const active =
    activeLayerStateId === null ? undefined : states.find((candidate) => candidate.id === activeLayerStateId)
  const visible = new Set<string>()
  for (const item of state.items) {
    if (!item.visible || item.source?.kind === 'layer_state') continue
    visible.add(item.id)
  }
  if (active === undefined) return visible
  for (const layerId of active.hideLayerIds) visible.delete(layerId)
  for (const layerId of active.showLayerIds) {
    if (state.items.some((item) => item.id === layerId)) visible.add(layerId)
  }
  return visible
}

export const LIVE2D_LAYER_DECOMPOSITION_SCHEMA = 'live2d-layer-decomposition/1' as const

/** 分解提供方模式：manual_psd 由 PSD 上传入口承担，分解运行只执行两种远程模式。 */
export const LIVE2D_DECOMPOSE_PROVIDER_MODES = ['private_worker', 'hf_space', 'manual_psd'] as const

export type Live2DDecomposeProviderMode = (typeof LIVE2D_DECOMPOSE_PROVIDER_MODES)[number]

export const live2dDecomposeProviderModeSchema = z.enum(LIVE2D_DECOMPOSE_PROVIDER_MODES)

export const LIVE2D_DECOMPOSE_RUN_PROVIDER_MODES = ['private_worker', 'hf_space'] as const

export type Live2DDecomposeRunProviderMode = (typeof LIVE2D_DECOMPOSE_RUN_PROVIDER_MODES)[number]

export const live2dDecomposeRunProviderModeSchema = z.enum(LIVE2D_DECOMPOSE_RUN_PROVIDER_MODES)

const consentHashSchema = z.string().regex(/^[a-f0-9]{64}$/)

/** 远程分解的可调参数；缺省值由提供方适配器补齐（分辨率 1280、种子 0、不拆分）。 */
export const live2dDecomposeParametersSchema = z
  .object({
    resolution: z.number().int().min(256).max(4096).optional(),
    seed: z.number().int().min(0).max(2_147_483_647).optional(),
    split: z.boolean().optional()
  })
  .strict()

export type Live2DDecomposeParameters = z.infer<typeof live2dDecomposeParametersSchema>

/** 单次分解的服务覆盖只携带地址引用与钥匙串引用；Token 值始终由本机宿主解析。 */
export const live2dDecomposeProviderConfigSchema = z
  .object({
    baseUrl: providerBaseUrlSchema
      .refine((value) => !/\s/.test(value), {
        message: 'provider URL must not contain whitespace'
      })
      .optional(),
    tokenRef: providerSecretRefSchema.optional()
  })
  .strict()
  .refine((value) => value.baseUrl !== undefined || value.tokenRef !== undefined, {
    message: 'provider config must contain baseUrl or tokenRef'
  })

export type Live2DDecomposeProviderConfig = z.infer<typeof live2dDecomposeProviderConfigSchema>

/** 分解请求冻结提供方、参数与上传授权；图层文档与立绘资产由版本与准备文档在服务端解析。 */
export const startLive2DSeeThroughRunInputSchema = z
  .object({
    providerMode: live2dDecomposeProviderModeSchema,
    providerConfig: live2dDecomposeProviderConfigSchema.optional(),
    parameters: live2dDecomposeParametersSchema.optional(),
    consentHash: consentHashSchema.optional()
  })
  .strict()

export type StartLive2DSeeThroughRunInput = z.infer<typeof startLive2DSeeThroughRunInputSchema>

/** 分解候选携带 PSD 资产、提供方版本与参数 hash；图层候选本身仍是未接受的文档状态。 */
export const live2dLayerDecompositionSchema = z
  .object({
    schemaVersion: z.literal(LIVE2D_LAYER_DECOMPOSITION_SCHEMA),
    psdAssetId: layerDocumentIdSchema,
    providerMode: live2dDecomposeRunProviderModeSchema,
    providerVersion: z.string().min(1).max(128),
    /** 远程提供方的具体 revision 与总耗时是证据字段；旧候选没有它们仍然有效。 */
    providerRevision: z.string().min(1).max(128).optional(),
    elapsedMs: z.number().int().nonnegative().optional(),
    parametersHash: z.string().regex(/^[0-9a-f]{64}$/),
    warnings: z.array(z.string().min(1).max(200)).max(50),
    candidate: live2dLayerDocumentStateSchema
  })
  .strict()

export type Live2DLayerDecomposition = z.infer<typeof live2dLayerDecompositionSchema>

/** 图层运行发现只暴露恢复页面所需的最小字段；完整上下文仍由运行详情接口提供。 */
export const live2DLayerRunSummarySchema = z
  .object({
    id: z.string().min(1).max(64),
    definitionId: z.string().min(1).max(64),
    status: agentRunStatusSchema,
    createdAt: z.number().int().nonnegative(),
    finishedAt: z.number().int().nonnegative().nullable(),
    errorCode: z.string().min(1).max(80).nullable()
  })
  .strict()

export type Live2DLayerRunSummary = z.infer<typeof live2DLayerRunSummarySchema>
