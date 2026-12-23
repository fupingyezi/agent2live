import { z } from 'zod'
import { LAYER_ROLES } from './live2d-layers'
import { layerOperationsSchema } from './live2d-layer-operations'
import { live2dLayerCutPathSchema } from './live2d-layer-cut-path'
import { facialExpressionBasePoseSchema } from './facial-expression-plan'
import { boardExpressionTransformSchema } from './live2d-preparation'

/** 一次图层助手运行只接受用户明确的意图、选区与目标层；row version 冻结用户看到的版本。 */
export const startLive2DLayerAgentRunInputSchema = z
  .object({
    intent: z.string().min(1).max(4000),
    /** 用户没有绘制像素选区时为空；有 mask 且 layer 为空时表示文档坐标选区。 */
    selectionMaskAssetId: z.string().min(1).max(64).nullable(),
    /** 旧版图层局部 mask 的所属图层；跨图层文档选区及整层运行均为空。 */
    selectionLayerId: z.string().min(1).max(64).nullable(),
    /** 用户手画的权威切分线；缺省表示沿用既有遮挡/色差拆分路径。 */
    cutPath: live2dLayerCutPathSchema.nullable().optional(),
    /** 空数组表示整篇图层文档；非空时限定本次运行的目标图层。 */
    targetLayerIds: z.array(z.string().min(1).max(64)).max(256),
    expectedDocumentRowVersion: z.number().int().positive(),
    sessionId: z.string().min(1).max(64).optional(),
    causedByRunId: z.string().min(1).max(64).optional(),
    model: z
      .object({ connectionId: z.string().min(1).max(64), modelId: z.string().min(1).max(128) })
      .strict()
      .optional()
  })
  .strict()

export type StartLive2DLayerAgentRunInput = z.infer<typeof startLive2DLayerAgentRunInputSchema>

export const LIVE2D_LAYER_AGENT_PROPOSAL_SCHEMA = 'live2d-layer-agent-proposal/2'

const proposalAssetIdSchema = z.string().min(1).max(64)

/**
 * 图层次优提案只携带声明式操作与可核对证据；像素资产必须先由工具登记，
 * 预览资产同样以 id 引用，最终由宿主在收尾阶段验证注册状态与基底。
 */
export const live2dLayerAgentProposalSchema = z
  .object({
    intent: z.string().min(1).max(4000),
    /** 空数组表示模型明确无法形成可应用改动；宿主只展示摘要，不创建候选。 */
    operations: layerOperationsSchema.min(0),
    evidence: z
      .object({
        summary: z.string().min(1).max(2000),
        previewAssetIds: z.array(proposalAssetIdSchema).max(16)
      })
      .strict()
  })
  .strict()

export type Live2DLayerAgentProposal = z.infer<typeof live2dLayerAgentProposalSchema>

/** 图层状态与补层运行输入：不要求选区或目标层，使用文档当前版本发起。 */
export const startLive2DLayerStateRunInputSchema = z
  .object({
    intent: z.string().trim().min(1).max(4000),
    /** facial_expressions 只处理脸部动作计划；缺省保持通用状态与补层逻辑。 */
    mode: z.literal('facial_expressions').optional(),
    /** 用户显式指定的动作键或中文名；仅 facial_expressions 模式使用。 */
    actions: z.array(z.string().trim().min(1).max(80)).max(32).optional(),
    /** 为 true 时计划只包含 actions 列出的动作，用于单项重试。 */
    onlyActions: z.boolean().optional(),
    /** 当前底图姿态；省略时计划标记为待确认，不默认为睁眼闭嘴。 */
    basePose: facialExpressionBasePoseSchema.optional(),
    expectedDocumentRowVersion: z.number().int().positive(),
    sessionId: z.string().min(1).max(64).optional(),
    causedByRunId: z.string().min(1).max(64).optional(),
    model: z
      .object({ connectionId: z.string().min(1).max(64), modelId: z.string().min(1).max(128) })
      .strict()
      .optional()
  })
  .strict()

export type StartLive2DLayerStateRunInput = z.infer<typeof startLive2DLayerStateRunInputSchema>

export const LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA = 'live2d-layer-state/1'

const layerStateResultIdSchema = z.string().min(1).max(64)

const layerStateNewLayerSchema = z
  .object({
    role: z.enum(LAYER_ROLES),
    name: z.string().min(1).max(255),
    bbox: z.tuple([z.number().int(), z.number().int(), z.number().int(), z.number().int()]),
    pixelAssetId: proposalAssetIdSchema,
    previewAssetId: proposalAssetIdSchema,
    afterLayerId: z.string().min(1).max(64).nullable().optional()
  })
  .strict()

export type Live2DLayerStateNewLayer = z.infer<typeof layerStateNewLayerSchema>

const layerStateResultBaseSchema = z
  .object({
    id: layerStateResultIdSchema,
    kind: z.enum(['add_layer_state', 'add_layer']),
    label: z.string().min(1).max(80),
    status: z.enum(['ready', 'failed']),
    failureReason: z.string().min(1).max(500).optional(),
    hideLayerIds: z.array(z.string().min(1).max(64)).max(256).optional(),
    newLayers: z.array(layerStateNewLayerSchema).max(64).optional(),
    evidence: z.record(z.string(), z.unknown()).default({})
  })
  .strict()

/** 每个结果独立表达一个状态或补层；failed 必须带原因，ready 必须带可落地的新层。 */
export const live2dLayerStateResultSchema = layerStateResultBaseSchema.superRefine((value, ctx) => {
  if (value.status === 'failed') {
    if (value.failureReason === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'failed result must include failureReason',
        path: ['failureReason']
      })
    }
    return
  }
  if (value.newLayers === undefined || value.newLayers.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'ready result must include newLayers',
      path: ['newLayers']
    })
    return
  }
  if (value.kind === 'add_layer_state') {
    if (value.hideLayerIds === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'add_layer_state result must include hideLayerIds',
        path: ['hideLayerIds']
      })
    }
    for (const [index, layer] of value.newLayers.entries()) {
      if (layer.afterLayerId !== undefined && layer.afterLayerId !== null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'add_layer_state layers cannot set afterLayerId',
          path: ['newLayers', index, 'afterLayerId']
        })
      }
    }
    return
  }
  for (const [index, layer] of value.newLayers.entries()) {
    if (typeof layer.afterLayerId !== 'string' || layer.afterLayerId.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'add_layer result requires afterLayerId insertion anchor',
        path: ['newLayers', index, 'afterLayerId']
      })
    }
  }
})

export type Live2DLayerStateResult = z.infer<typeof live2dLayerStateResultSchema>

export const live2dLayerStateOutputSchema = z
  .object({
    schemaVersion: z.literal(LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA),
    results: z.array(live2dLayerStateResultSchema).max(32)
  })
  .strict()

export type Live2DLayerStateOutput = z.infer<typeof live2dLayerStateOutputSchema>

export const LAYER_SPLIT_STRATEGIES = ['ciede2000', 'luma'] as const

export type LayerSplitStrategy = (typeof LAYER_SPLIT_STRATEGIES)[number]

/** 宿主固定算子的边界值；策略默认参数由实测常量表提供，调用方只覆盖有限范围。 */
export const LAYER_SPLIT_LIMITS = {
  ciedeThresholdMax: 100,
  lumaThresholdMax: 255,
  initClusterMin: 2,
  initClusterMax: 64,
  minRegionAreaMax: 1_000_000,
  featherRadiusMax: 16
} as const

/** 宿主色差算子的默认参数表；每个策略各自独立，luma 不接受初始聚类数。 */
export const LAYER_SPLIT_DEFAULTS = {
  ciede2000: {
    threshold: 6,
    initCluster: 16,
    minRegionArea: 24,
    featherRadius: 1
  },
  luma: {
    threshold: 32,
    minRegionArea: 24,
    featherRadius: 1
  }
} as const

export const LAYER_SPLIT_ERROR_CODES = [
  'LAYER_SPLIT_UNSUPPORTED',
  'NO_REGION',
  'MASK_OUTSIDE',
  'ASSET_INVALID',
  'LAYER_OPERATION_INVALID'
] as const

export type LayerSplitErrorCode = (typeof LAYER_SPLIT_ERROR_CODES)[number]

export const LAYER_OCCLUSION_SPLIT_ERROR_CODES = [
  'NO_REFERENCE_CONTOUR',
  'BOUNDARY_INVALID',
  'MISSING_PIXELS_UNSUPPORTED'
] as const

export type LayerOcclusionSplitErrorCode = (typeof LAYER_OCCLUSION_SPLIT_ERROR_CODES)[number]

/** 按遮挡拆分的默认参数与色差拆分共享同一组视觉参数结构，初值与色差拆分的清洗参数一致。 */
export const LAYER_OCCLUSION_SPLIT_DEFAULTS = {
  featherRadius: 1,
  minRegionArea: 24
} as const

export const LAYER_OCCLUSION_FRONT_REGIONS = ['overlap', 'outside'] as const

export type LayerOcclusionFrontRegion = (typeof LAYER_OCCLUSION_FRONT_REGIONS)[number]

const layerAgentEntityIdSchema = z.string().min(1).max(64)

const layerAgentBboxSchema = z.tuple([z.number().int(), z.number().int(), z.number().int(), z.number().int()])

export const layerIntersectMaskInputSchema = z
  .object({
    documentId: layerAgentEntityIdSchema,
    layerId: layerAgentEntityIdSchema,
    maskAssetId: layerAgentEntityIdSchema,
    /** mask 是选区图层的本地像素；null 表示 mask 已经使用文档坐标。 */
    selectionLayerId: layerAgentEntityIdSchema.nullable()
  })
  .strict()

export type LayerIntersectMaskInput = z.infer<typeof layerIntersectMaskInputSchema>

export const layerMaskIntersectionSchema = z
  .object({
    schemaVersion: z.literal('live2d-mask-intersection/1'),
    documentId: layerAgentEntityIdSchema,
    layerId: layerAgentEntityIdSchema,
    maskAssetId: layerAgentEntityIdSchema,
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    /** 目标图层在文档坐标中的原点。 */
    origin: z.tuple([z.number().int(), z.number().int()]),
    /** 求交后的非空像素包围盒，使用目标图层本地坐标。 */
    bbox: layerAgentBboxSchema,
    pixelCount: z.number().int().positive(),
    /** 交集像素占目标图层面积的比例。 */
    coverage: z.number().min(0).max(1),
    /** 原选区位于目标图层包围盒之外（或落在透明像素上）的比例。 */
    outsideRatio: z.number().min(0).max(1)
  })
  .strict()

export type LayerMaskIntersection = z.infer<typeof layerMaskIntersectionSchema>

export const layerSplitByColorInputSchema = z
  .object({
    documentId: layerAgentEntityIdSchema,
    layerId: layerAgentEntityIdSchema,
    /** 求交后的 mask；null 表示拆分整个目标图层。 */
    maskAssetId: layerAgentEntityIdSchema.nullable(),
    strategy: z.enum(LAYER_SPLIT_STRATEGIES),
    threshold: z.number().min(0).max(255).optional(),
    initCluster: z.number().int().min(2).max(64).optional(),
    minRegionArea: z.number().int().min(0).max(1_000_000).optional(),
    featherRadius: z.number().int().min(0).max(16).optional()
  })
  .strict()

export type LayerSplitByColorInput = z.infer<typeof layerSplitByColorInputSchema>

const layerAgentRegionSchema = z.tuple([
  z.number().int().nonnegative(),
  z.number().int().nonnegative(),
  z.number().int().nonnegative(),
  z.number().int().nonnegative()
])

export const layerReferenceInputSchema = z
  .object({
    documentId: layerAgentEntityIdSchema,
    /** 原画画布坐标 [x0, y0, x1, y1]；缺省为整张画布。 */
    region: layerAgentRegionSchema.optional()
  })
  .strict()

export type LayerReferenceInput = z.infer<typeof layerReferenceInputSchema>

export const layerReferenceResultSchema = z
  .object({
    schemaVersion: z.literal('live2d-layer-reference/1'),
    documentId: layerAgentEntityIdSchema,
    assetId: layerAgentEntityIdSchema,
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    sourceAssetId: layerAgentEntityIdSchema,
    sourceWidth: z.number().int().positive(),
    sourceHeight: z.number().int().positive(),
    region: layerAgentRegionSchema
  })
  .strict()

export type LayerReferenceResult = z.infer<typeof layerReferenceResultSchema>

export const layerSplitByOcclusionInputSchema = z
  .object({
    documentId: layerAgentEntityIdSchema,
    layerId: layerAgentEntityIdSchema,
    referenceLayerId: layerAgentEntityIdSchema,
    /** overlap = 与参照层不透明轮廓重叠的目标层像素归前片；outside = 轮廓之外的目标层像素归前片。 */
    frontRegion: z.enum(LAYER_OCCLUSION_FRONT_REGIONS),
    /** 被遮挡侧缺失像素的补全资产；宽高必须等于目标层 bbox，来源须为本次运行生成。 */
    generatedAssetId: layerAgentEntityIdSchema.optional(),
    featherRadius: z.number().int().min(0).max(16).optional(),
    minRegionArea: z.number().int().min(0).max(1_000_000).optional()
  })
  .strict()

export type LayerSplitByOcclusionInput = z.infer<typeof layerSplitByOcclusionInputSchema>

/** 路径拆分只接受目标层标识；权威切分线从本次运行冻结的输入读取，模型不能传入坐标。 */
export const layerSplitByPathInputSchema = z
  .object({
    documentId: layerAgentEntityIdSchema,
    layerId: layerAgentEntityIdSchema
  })
  .strict()

export type LayerSplitByPathInput = z.infer<typeof layerSplitByPathInputSchema>

export const layerSplitFragmentSchema = z
  .object({
    slot: z.enum(['a', 'b']),
    pixelAssetId: layerAgentEntityIdSchema,
    previewAssetId: layerAgentEntityIdSchema,
    maskAssetId: layerAgentEntityIdSchema,
    /** 原目标图层在文档坐标中的完整包围盒；片段资产保持同一画布尺寸并透明补边。 */
    bbox: layerAgentBboxSchema,
    /** 片段非透明像素在文档坐标中的包围盒。 */
    contentBbox: layerAgentBboxSchema,
    pixelCount: z.number().int().positive()
  })
  .strict()

export type LayerSplitFragment = z.infer<typeof layerSplitFragmentSchema>

/**
 * 拆分算子共享的返回结构。按遮挡拆分时 fragments[0]（slot a）固定为前片、fragments[1]（slot b）
 * 固定为后片；按色差拆分的 a/b 只表示两个互补片段，没有前后语义。
 */
export const layerSplitResultSchema = z
  .object({
    schemaVersion: z.literal('live2d-layer-split/1'),
    documentId: layerAgentEntityIdSchema,
    layerId: layerAgentEntityIdSchema,
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    fragments: z.array(layerSplitFragmentSchema).length(2)
  })
  .strict()

export type LayerSplitResult = z.infer<typeof layerSplitResultSchema>

export const layerSplitByColorResultSchema = layerSplitResultSchema

export type LayerSplitByColorResult = LayerSplitResult

export const layerSplitByOcclusionResultSchema = layerSplitResultSchema

export type LayerSplitByOcclusionResult = LayerSplitResult

export const LAYER_FACIAL_PREPARE_TOOL_ID = 'facial.prepare'

export const layerFacialPrepareInputSchema = z
  .object({
    documentId: layerAgentEntityIdSchema,
    actionKey: z.string().min(1).max(64),
    referenceAssetId: layerAgentEntityIdSchema
  })
  .strict()

export type LayerFacialPrepareInput = z.infer<typeof layerFacialPrepareInputSchema>

export const layerFacialPreparedPartSchema = z
  .object({
    assetId: layerAgentEntityIdSchema,
    previewAssetId: layerAgentEntityIdSchema,
    bbox: z.tuple([z.number().int(), z.number().int(), z.number().int(), z.number().int()]),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    name: z.string().min(1).max(80)
  })
  .strict()

export type LayerFacialPreparedPart = z.infer<typeof layerFacialPreparedPartSchema>

export const layerFacialPrepareResultSchema = z
  .object({
    schemaVersion: z.literal('live2d-facial-prepare/1'),
    documentId: layerAgentEntityIdSchema,
    actionKey: z.string().min(1).max(64),
    referenceAssetId: layerAgentEntityIdSchema,
    quality: z.enum(['reusable', 'extractable', 'reference_only']),
    parts: z.array(layerFacialPreparedPartSchema).max(8),
    transform: boardExpressionTransformSchema.nullable(),
    reason: z.string().min(1).max(300).nullable(),
    cacheKey: z.string().regex(/^[0-9a-f]{64}$/)
  })
  .strict()

export type LayerFacialPrepareResult = z.infer<typeof layerFacialPrepareResultSchema>

export const LAYER_VALIDATE_TOOL_ID = 'layer.validate'

export const layerValidateInputSchema = z
  .object({
    documentId: layerAgentEntityIdSchema,
    operations: layerOperationsSchema,
    previewAssetIds: z.array(layerAgentEntityIdSchema).max(16).optional()
  })
  .strict()

export type LayerValidateInput = z.infer<typeof layerValidateInputSchema>

export const layerValidateIssueSchema = z
  .object({
    severity: z.enum(['block', 'warning']),
    code: z.string().min(1).max(64),
    message: z.string().min(1).max(500),
    layerId: layerAgentEntityIdSchema.optional()
  })
  .strict()

export type LayerValidateIssue = z.infer<typeof layerValidateIssueSchema>

export const layerValidateResultSchema = z
  .object({
    schemaVersion: z.literal('live2d-layer-validation/1'),
    documentId: layerAgentEntityIdSchema,
    ok: z.boolean(),
    issues: z.array(layerValidateIssueSchema).max(64)
  })
  .strict()

export type LayerValidateResult = z.infer<typeof layerValidateResultSchema>
