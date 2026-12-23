import { z } from 'zod'

const entityIdSchema = z.string().min(1).max(64)
const hashSchema = z.string().regex(/^[0-9a-f]{64}$/)

export const targetRequirementsSchema = z
  .object({
    schemaVersion: z.literal('live2d-target-requirements/1'),
    bodyRange: z.enum(['full_body', 'half_body', 'bust']),
    requireHands: z.boolean(),
    requireFeet: z.boolean(),
    expressions: z.array(z.string().min(1).max(40)).max(20).default([]),
    mouthShapes: z.enum(['none', 'basic', 'full']).default('basic'),
    motionRange: z.enum(['low', 'medium', 'high']).default('medium'),
    background: z.enum(['transparent', 'solid']).default('transparent'),
    notes: z.string().max(2000).optional()
  })
  .strict()

export type TargetRequirements = z.infer<typeof targetRequirementsSchema>

export const BOARD_REFERENCE_ASSET_ROLES = ['expression', 'palette', 'detail', 'occlusion', 'view'] as const

export type BoardReferenceAssetRole = (typeof BOARD_REFERENCE_ASSET_ROLES)[number]

export const BOARD_EXPRESSION_META_VERSION = 'board-expression-reference/1' as const

export const BOARD_EXPRESSION_QUALITY_STATUSES = [
  'reusable',
  'extractable',
  'reference_only',
  'failed'
] as const

export type BoardExpressionQualityStatus = (typeof BOARD_EXPRESSION_QUALITY_STATUSES)[number]

/** 表情参考图相对主图的坐标变换；缺少有效配准信息时参考只能作为视觉素材，不参与动作对齐。 */
export const boardExpressionTransformSchema = z
  .object({
    scale: z.number().positive(),
    offsetX: z.number(),
    offsetY: z.number(),
    rotationDeg: z.number()
  })
  .strict()

export type BoardExpressionTransform = z.infer<typeof boardExpressionTransformSchema>

export const boardExpressionReferenceMetaSchema = z
  .object({
    version: z.literal(BOARD_EXPRESSION_META_VERSION),
    actionKey: z.string().min(1).max(64),
    mainAssetId: entityIdSchema,
    mainContentHash: hashSchema,
    canvas: z
      .object({
        width: z.number().int().positive(),
        height: z.number().int().positive()
      })
      .strict(),
    crop: z
      .tuple([
        z.number().int().nonnegative(),
        z.number().int().nonnegative(),
        z.number().int().nonnegative(),
        z.number().int().nonnegative()
      ])
      .nullable(),
    transform: boardExpressionTransformSchema.nullable(),
    maskAssetId: entityIdSchema.nullable(),
    partAssetIds: z.array(entityIdSchema).max(16),
    quality: z
      .object({
        status: z.enum(BOARD_EXPRESSION_QUALITY_STATUSES),
        reason: z.string().min(1).max(300).nullable()
      })
      .strict()
  })
  .strict()

export type BoardExpressionReferenceMeta = z.infer<typeof boardExpressionReferenceMetaSchema>

export const boardExpressionFailureSchema = z
  .object({
    actionKey: z.string().min(1).max(64),
    label: z.string().min(1).max(80),
    reason: z.string().min(1).max(300)
  })
  .strict()

export type BoardExpressionFailure = z.infer<typeof boardExpressionFailureSchema>

export const boardExpressionFailuresSchema = z.array(boardExpressionFailureSchema).max(64)

export const boardExpressionRetryActionSchema = z
  .object({
    actionKey: z.string().min(1).max(64),
    label: z.string().min(1).max(80)
  })
  .strict()

export type BoardExpressionRetryAction = z.infer<typeof boardExpressionRetryActionSchema>

export const boardExpressionRetryActionsSchema = z.array(boardExpressionRetryActionSchema).min(1).max(32)

/** 角色板参考资产是只读视觉参考；主分层图与它们分开存放。 */
export const boardReferenceAssetSchema = z
  .object({
    assetId: entityIdSchema,
    role: z.enum(BOARD_REFERENCE_ASSET_ROLES),
    label: z.string().min(1).max(100),
    expressionKey: z.string().min(1).max(64).optional(),
    /** 表情参考的动作元数据；内部生成统一写入，外部参考可缺省，缺少元数据的参考只作视觉参考。 */
    expressionMeta: boardExpressionReferenceMetaSchema.optional()
  })
  .strict()

export type BoardReferenceAsset = z.infer<typeof boardReferenceAssetSchema>

export const boardReferenceAssetsSchema = z.array(boardReferenceAssetSchema).max(64)

export const LIVE2D_BOARD_PROMPT_SCHEMA = 'live2d-board-prompt/1'

export const LIVE2D_BOARD_GENERATION_SCHEMA = 'live2d-board-generation/1'

/** 角色板提示词始终是一份完整文本，界面上的段落差异只是展示层拆分。 */
export const live2dBoardPromptSchema = z
  .object({
    schemaVersion: z.literal(LIVE2D_BOARD_PROMPT_SCHEMA),
    prompt: z.string().trim().min(1).max(30_000)
  })
  .strict()

export type Live2DBoardPrompt = z.infer<typeof live2dBoardPromptSchema>

/** 单个生成运行产出主视图及若干只读参考图，并冻结生成时的提示词 hash。 */
export const live2dBoardGenerationSchema = z
  .object({
    schemaVersion: z.literal(LIVE2D_BOARD_GENERATION_SCHEMA),
    assetId: entityIdSchema,
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    /** 主视图之外的角色板参考图；新结果显式写入（可为空数组），缺少该字段的旧记录按空列表读取。 */
    boardReferenceAssets: boardReferenceAssetsSchema.default([]),
    /** 单项表情生成失败时保留主图与其他成功项，逐项记录原因。 */
    expressionFailures: boardExpressionFailuresSchema.optional(),
    /** 主图实际内容的 sha256，供表情参考与单项重试绑定当前主图。 */
    mainContentHash: hashSchema.optional(),
    promptHash: hashSchema,
    generationSeq: z.number().int().positive(),
    providerVersion: z.string().min(1).max(100)
  })
  .strict()

export type Live2DBoardGeneration = z.infer<typeof live2dBoardGenerationSchema>

const boardModelSelectionSchema = z
  .object({
    connectionId: entityIdSchema,
    modelId: z.string().min(1).max(128)
  })
  .strict()

export const live2dBoardPromptInputSchema = z
  .object({
    feedback: z.string().max(4_000).default(''),
    model: boardModelSelectionSchema.optional(),
    sessionId: z.string().min(1).max(64).optional(),
    causedByRunId: z.string().min(1).max(64).optional()
  })
  .strict()

export type Live2DBoardPromptInput = z.infer<typeof live2dBoardPromptInputSchema>

export const live2dBoardPromptReplaceInputSchema = z
  .object({
    prompt: z.string().trim().min(1).max(30_000)
  })
  .strict()

export type Live2DBoardPromptReplaceInput = z.infer<typeof live2dBoardPromptReplaceInputSchema>

export const live2dBoardGenerateInputSchema = z
  .object({
    boardPromptHash: hashSchema,
    model: boardModelSelectionSchema.optional(),
    size: z.string().min(1).max(32).optional(),
    /** 单项重试绑定当前主图哈希，只重新生成列出的表情动作。 */
    expressionRetry: z
      .object({
        mainHash: hashSchema,
        actions: z.array(boardExpressionRetryActionSchema).min(1).max(32)
      })
      .strict()
      .optional()
  })
  .strict()

export type Live2DBoardGenerateInput = z.infer<typeof live2dBoardGenerateInputSchema>

export interface Live2DBoardSourceUploadResult {
  assetId: string
  document: {
    id: string
    rowVersion: number
    contentHash: string
    state: Record<string, unknown>
  }
}
