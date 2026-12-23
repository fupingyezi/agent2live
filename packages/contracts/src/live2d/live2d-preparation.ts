import { z } from 'zod'

/** 适用性检查固定十二项，报告、视觉观察和风险决策都用这些稳定 id 对齐。 */
export const SUITABILITY_CHECK_IDS = [
  'canvas.bounds',
  'resolution.min',
  'background.separability',
  'color.separation',
  'subject.count',
  'layout.montage',
  'pose.occlusion',
  'body.range',
  'expression.info',
  'text.presence',
  'props.risk',
  'identity.anchors'
] as const

/** 立绘是否满足 Live2D 拆分与绑定的前置条件。 */
export type SuitabilityCheckId = (typeof SUITABILITY_CHECK_IDS)[number]

/** not_applicable 只由本地报告使用；视觉观察只回答可检测的四种状态。 */
export const SUITABILITY_CHECK_STATUSES = [
  'pass',
  'warning',
  'blocker',
  'needs_user',
  'not_applicable'
] as const

export type SuitabilityCheckStatus = (typeof SUITABILITY_CHECK_STATUSES)[number]

/** incomplete 表示仍有检查等待用户补充信息，不是最终通过状态。 */
export const SUITABILITY_OVERALL = ['pass', 'warning', 'blocker', 'incomplete'] as const

export type SuitabilityOverall = (typeof SUITABILITY_OVERALL)[number]

/** 用户只能确认警告或明确接受阻塞风险，不存在静默放行。 */
export const LIVE2D_AUDIT_DECISIONS = ['acknowledge_warnings', 'accept_risk'] as const

export type Live2DAuditDecision = (typeof LIVE2D_AUDIT_DECISIONS)[number]

/** 一次性审计的生命周期；只有 preview_ready 与 stale 携带报告。 */
export const LIVE2D_AUDIT_STATUSES = ['queued', 'running', 'preview_ready', 'failed', 'stale'] as const

export type Live2DAuditStatus = (typeof LIVE2D_AUDIT_STATUSES)[number]

const entityIdSchema = z.string().min(1).max(64)
const hashSchema = z.string().regex(/^[0-9a-f]{64}$/)
const evidenceSchema = z.record(z.string(), z.unknown())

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

export const suitabilityCheckSchema = z
  .object({
    id: z.enum(SUITABILITY_CHECK_IDS),
    status: z.enum(SUITABILITY_CHECK_STATUSES),
    message: z.string().min(1).max(500),
    confidence: z.number().min(0).max(1).optional(),
    evidence: evidenceSchema.optional()
  })
  .strict()

export type SuitabilityCheck = z.infer<typeof suitabilityCheckSchema>

/** 总体状态只由最坏检查推导：blocker 压过需要用户补充，再压过警告。 */
function overallFor(checks: readonly SuitabilityCheck[]): SuitabilityOverall {
  if (checks.some((check) => check.status === 'blocker')) return 'blocker'
  if (checks.some((check) => check.status === 'needs_user')) return 'incomplete'
  if (checks.some((check) => check.status === 'warning')) return 'warning'
  return 'pass'
}

function refineSuitabilityReport(
  value: { overall: SuitabilityOverall; checks: SuitabilityCheck[] },
  ctx: z.RefinementCtx
): void {
  const seen = new Set<SuitabilityCheckId>()
  for (const [index, check] of value.checks.entries()) {
    if (seen.has(check.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'duplicate suitability check id',
        path: ['checks', index, 'id']
      })
    }
    seen.add(check.id)
  }
  const missing = SUITABILITY_CHECK_IDS.filter((id) => !seen.has(id))
  if (missing.length > 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `missing suitability checks: ${missing.join(', ')}`,
      path: ['checks']
    })
  }
  const expected = overallFor(value.checks)
  if (value.overall !== expected) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `overall must be ${expected} for the reported checks`,
      path: ['overall']
    })
  }
}

export const suitabilityReportSchema = z
  .object({
    schemaVersion: z.literal('live2d-suitability-report/1'),
    target: targetRequirementsSchema,
    overall: z.enum(SUITABILITY_OVERALL),
    checks: z.array(suitabilityCheckSchema).length(SUITABILITY_CHECK_IDS.length),
    summary: z.string().max(2000)
  })
  .strict()
  .superRefine(refineSuitabilityReport)

export type SuitabilityReport = z.infer<typeof suitabilityReportSchema>

export const visionObservationSchema = z
  .object({
    schemaVersion: z.literal('live2d-vision-observation/1'),
    checks: z
      .array(
        z
          .object({
            id: z.enum(SUITABILITY_CHECK_IDS),
            status: z.enum(['pass', 'warning', 'blocker', 'needs_user']),
            message: z.string().min(1).max(500),
            confidence: z.number().min(0).max(1),
            evidence: evidenceSchema.optional()
          })
          .strict()
      )
      .max(SUITABILITY_CHECK_IDS.length),
    identityAnchors: z.array(z.string().min(1).max(200)).max(20).optional(),
    summary: z.string().max(2000).optional()
  })
  .strict()

export type VisionObservation = z.infer<typeof visionObservationSchema>

export const live2DAuditVisionInputSchema = z
  .object({
    connectionId: entityIdSchema,
    modelId: z.string().min(1).max(128),
    consentToken: z.string().min(1).max(200)
  })
  .strict()

export type Live2DAuditVisionInput = z.infer<typeof live2DAuditVisionInputSchema>

export const startLive2DAuditInputSchema = z
  .object({
    subjectAssetId: entityIdSchema,
    target: targetRequirementsSchema,
    vision: live2DAuditVisionInputSchema.optional()
  })
  .strict()

export type StartLive2DAuditInput = z.infer<typeof startLive2DAuditInputSchema>

export const decisionLive2DAuditInputSchema = z
  .object({
    decision: z.enum(LIVE2D_AUDIT_DECISIONS),
    checkIds: z.array(z.enum(SUITABILITY_CHECK_IDS)).min(1).max(SUITABILITY_CHECK_IDS.length),
    reason: z.string().trim().min(1).max(1000)
  })
  .strict()
  .superRefine((value, ctx) => {
    if (new Set(value.checkIds).size !== value.checkIds.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'checkIds must be unique',
        path: ['checkIds']
      })
    }
  })

export type DecisionLive2DAuditInput = z.infer<typeof decisionLive2DAuditInputSchema>

/** 完成准备只确认审计身份；文档行版本仍由 If-Match 单独传递。 */
export const markLive2DPreparationReadyInputSchema = z.object({ auditId: entityIdSchema }).strict()

export type MarkLive2DPreparationReadyInput = z.infer<typeof markLive2DPreparationReadyInputSchema>

/** 规划请求可显式指定模型；省略时只写确定性规格，不创建 Agent 运行。 */
export const planPreparationInputSchema = z
  .object({
    target: targetRequirementsSchema,
    identityAnchors: z.array(z.string().min(1).max(200)).max(20).optional(),
    notes: z.string().max(2000).optional(),
    model: z
      .object({
        connectionId: entityIdSchema,
        modelId: z.string().min(1).max(128)
      })
      .strict()
      .optional()
  })
  .strict()

export type PlanPreparationInput = z.infer<typeof planPreparationInputSchema>

/** 公开生成请求是候选总数；每个候选仍由独立的生成运行承载。 */
export const generateReadyArtInputSchema = z
  .object({
    planHash: hashSchema,
    count: z.number().int().min(2).max(4)
  })
  .strict()

export type GenerateReadyArtInput = z.infer<typeof generateReadyArtInputSchema>

export interface Live2DPreparationPlanStartResult {
  agentRunId: string | null
  planHash: string
}

export interface Live2DReadyArtRunStartResult {
  candidateIndex: number
  agentRunId: string
  /** 候选记录在运行收尾后写入；首次响应时通常为空。 */
  editRunId: string | null
}

export interface Live2DReadyArtRunsStartResult {
  items: Live2DReadyArtRunStartResult[]
}

export interface Live2DReadyArtUploadResult {
  assetId: string
  auditId: string
}

export interface Live2DAuditDto {
  id: string
  agentRunId: string
  live2dProjectVersionId: string
  subjectAssetId: string
  inputHash: string
  status: Live2DAuditStatus
  overall: SuitabilityOverall
  report: SuitabilityReport | null
  decisions: Array<{
    id: string
    decision: Live2DAuditDecision
    checkIds: SuitabilityCheckId[]
    reason: string
  }>
  createdAt: number
  finishedAt: number | null
}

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
