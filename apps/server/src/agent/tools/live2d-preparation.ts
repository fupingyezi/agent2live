import sharp from 'sharp'
import { z } from 'zod'
import {
  SUITABILITY_CHECK_IDS,
  live2dBoardGenerationSchema,
  suitabilityCheckSchema,
  type Live2DDocumentDto
} from '@agent2live/contracts'
import { defineTool, type ToolHandle, type ToolScope } from '@agent2live/agent-runtime'
import type { Live2DDocumentService } from '../../live2d/documents'
import type { AssetService } from '../../services/assets'
import { MIN_IMAGE_DIMENSION } from '../../images/validate'

/** 工具回调只拿到 run 标识和取消信号：证据归属由 run 承载，回调不自行读写运行表。 */
export interface PreparationToolContext {
  runId: string
  signal: AbortSignal
}

/** 三个工具都只在 run 固定的 Live2D 文档上工作。 */
export const LIVE2D_PREPARATION_SCOPE_KIND = 'live2dDocument'

export const LIVE2D_PREPARATION_TOOL_VERSION = '1.0.0'

export const IMAGE_INSPECT_TOOL_ID = 'image.inspect'

export const IMAGE_OBSERVE_TOOL_ID = 'image.observe'

export const IMAGE_GENERATE_TOOL_ID = 'image.generate'

export const LIVE2D_BOARD_GENERATE_TOOL_ID = 'live2d.board.generate'

/** 视觉裁剪只暴露固定三段身体区域，模型不能请求任意像素范围。 */
export const PREPARATION_CROP_IDS = ['head', 'hands', 'feet'] as const

export type PreparationCropId = (typeof PREPARATION_CROP_IDS)[number]

const READ_TIMEOUT_MS = 120_000

const READ_MAX_OUTPUT_BYTES = 1024 * 1024

const GENERATE_TIMEOUT_MS = 300_000

const GENERATE_MAX_OUTPUT_BYTES = 64 * 1024

const OBSERVE_MAX_EDGE = 1024

const entityIdSchema = z.string().min(1).max(64)

const hashSchema = z.string().regex(/^[0-9a-f]{64}$/)

export const preparationInspectInputSchema = z
  .object({
    projectVersionId: entityIdSchema,
    subjectAssetId: entityIdSchema
  })
  .strict()

export type PreparationInspectInput = z.infer<typeof preparationInspectInputSchema>

/** 每个裁剪区域只出现一次；固定三段是模型可读取的全部视觉证据范围。 */
const preparationCropIdsSchema = z
  .array(z.enum(PREPARATION_CROP_IDS))
  .min(1)
  .max(PREPARATION_CROP_IDS.length)
  .superRefine((value, ctx) => {
    if (new Set(value).size !== value.length) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'cropIds must be unique', path: [] })
    }
  })

export const preparationObserveInputSchema = z
  .object({
    projectVersionId: entityIdSchema,
    subjectAssetId: entityIdSchema,
    cropIds: preparationCropIdsSchema
  })
  .strict()

export type PreparationObserveInput = z.infer<typeof preparationObserveInputSchema>

/** 单个生成运行只产出一个候选；批量请求由宿主拆成多个运行。 */
export const preparationGenerateInputSchema = z
  .object({
    projectVersionId: entityIdSchema,
    planHash: hashSchema,
    count: z.number().int().min(1).max(4).default(1)
  })
  .strict()

export type PreparationGenerateInput = z.input<typeof preparationGenerateInputSchema>

export const live2dBoardGenerateInputSchema = z
  .object({
    projectVersionId: entityIdSchema,
    boardPromptHash: hashSchema,
    generationSeq: z.number().int().positive(),
    providerConnectionId: entityIdSchema.optional(),
    modelId: z.string().min(1).max(128).optional(),
    imageSize: z.string().min(1).max(32).optional()
  })
  .strict()

export type Live2DBoardGenerateInput = z.infer<typeof live2dBoardGenerateInputSchema>

const foregroundSchema = z
  .object({
    bbox: z.tuple([z.number(), z.number(), z.number(), z.number()]),
    coverage: z.number().min(0).max(1)
  })
  .strict()

/** 每项检查只允许出现一次；数组长度固定为检查清单长度，唯一即覆盖全部检查。 */
function refineUniqueCheckIds(checks: readonly { id: string }[], ctx: z.RefinementCtx): void {
  const seen = new Set<string>()
  for (const [index, check] of checks.entries()) {
    if (seen.has(check.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'duplicate suitability check id',
        path: ['checks', index, 'id']
      })
    }
    seen.add(check.id)
  }
}

export const scriptAuditResultSchema = z
  .object({
    schemaVersion: z.literal('live2d-script-audit/1'),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    checks: z.array(suitabilityCheckSchema).length(SUITABILITY_CHECK_IDS.length),
    foreground: foregroundSchema,
    metrics: z.record(z.string(), z.number())
  })
  .strict()
  .superRefine((value, ctx) => refineUniqueCheckIds(value.checks, ctx))

export type ScriptAuditResult = z.infer<typeof scriptAuditResultSchema>

const cropSchema = z
  .object({
    cropId: entityIdSchema,
    assetId: entityIdSchema,
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp']).optional()
  })
  .strict()

export const visionObserveResultSchema = z
  .object({
    schemaVersion: z.literal('live2d-vision-observe/1'),
    crops: z.array(cropSchema).min(1).max(8),
    summary: z.string().max(2000).optional()
  })
  .strict()

export type VisionObserveResult = z.infer<typeof visionObserveResultSchema>

const candidateSchema = z
  .object({
    assetId: entityIdSchema,
    width: z.number().int().positive(),
    height: z.number().int().positive()
  })
  .strict()

export const readyArtGenerationResultSchema = z
  .object({
    schemaVersion: z.literal('live2d-ready-art-generation/1'),
    candidates: z.array(candidateSchema).min(1).max(4),
    providerVersion: z.string().min(1).max(100)
  })
  .strict()

export type ReadyArtGenerationResult = z.infer<typeof readyArtGenerationResultSchema>

export type InspectCallback = (
  input: PreparationInspectInput,
  context: PreparationToolContext
) => ScriptAuditResult | Promise<ScriptAuditResult>

export type ObserveCallback = (
  input: PreparationObserveInput,
  context: PreparationToolContext
) => VisionObserveResult | Promise<VisionObserveResult>

export type GenerateCallback = (
  input: PreparationGenerateInput,
  context: PreparationToolContext
) => ReadyArtGenerationResult | Promise<ReadyArtGenerationResult>

export type BoardGenerateCallback = (
  input: Live2DBoardGenerateInput,
  context: PreparationToolContext
) =>
  | ReturnType<typeof live2dBoardGenerationSchema.parse>
  | Promise<ReturnType<typeof live2dBoardGenerationSchema.parse>>

export interface PreparationToolHandlesInput {
  inspect: InspectCallback
  observe: ObserveCallback
  generate: GenerateCallback
  documents: Pick<Live2DDocumentService, 'get'>
  /** 来源 ArtVersion 的 artwork 资产；它既是允许的主体资产，也是身份参考。 */
  sourceArtworkAssetId(projectVersionId: string): string
}

function stateString(state: Record<string, unknown>, key: string): string | null {
  const value = state[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}

/** 主体资产只能来自当前主体、审计主体、已接受的分层用立绘或该版本的来源 artwork。 */
function subjectAssetIdsOf(
  document: Live2DDocumentDto,
  sourceArtworkAssetId: (projectVersionId: string) => string
): Set<string> {
  const allowed = new Set<string>()
  const subjectAssetId = stateString(document.state, 'subjectAssetId')
  if (subjectAssetId !== null) allowed.add(subjectAssetId)
  const auditSubjectAssetId = stateString(document.state, 'auditSubjectAssetId')
  if (auditSubjectAssetId !== null) allowed.add(auditSubjectAssetId)
  const layerReadyArtAssetId = stateString(document.state, 'layerReadyArtAssetId')
  if (layerReadyArtAssetId !== null) allowed.add(layerReadyArtAssetId)
  allowed.add(sourceArtworkAssetId(document.live2dProjectVersionId))
  return allowed
}

function requirePreparationDocument(document: Live2DDocumentDto, projectVersionId: string): void {
  if (document.kind !== 'preparation') {
    throw new Error(`live2d preparation tools require a preparation document, got ${document.kind}`)
  }
  if (projectVersionId !== document.live2dProjectVersionId) {
    throw new Error('live2d preparation tool projectVersionId does not match the bound document')
  }
}

interface PreparationScopeInput {
  toolId: string
  documents: Pick<Live2DDocumentService, 'get'>
  sourceArtworkAssetId: (projectVersionId: string) => string
  validate(value: unknown, document: Live2DDocumentDto): void
}

/**
 * 绑定只由宿主按 run 的 scope 与工具输入共同解析：模型给的版本、主体资产和计划 hash
 * 都必须命中当前文档，文档被改写后基底比对会先于审批拒绝调用。
 */
function preparationScope(input: PreparationScopeInput): ToolScope {
  return {
    kinds: [LIVE2D_PREPARATION_SCOPE_KIND],
    requiresBase: true,
    async resolveBinding(value, context) {
      if (context.run.scope.kind !== LIVE2D_PREPARATION_SCOPE_KIND) {
        throw new Error(`${input.toolId} requires a live2dDocument run scope`)
      }
      const document = input.documents.get(context.run.scope.id)
      input.validate(value, document)
      return {
        rootScope: context.run.scope,
        resource: {
          kind: LIVE2D_PREPARATION_SCOPE_KIND,
          id: context.run.scope.id,
          baseHash: document.contentHash
        }
      }
    }
  }
}

function parseScopeInput<T>(schema: z.ZodType<T>, value: unknown, toolId: string): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    throw new Error(`${toolId} input is invalid for scope binding`)
  }
  return parsed.data
}

function toolParameters(properties: Record<string, unknown>, required: string[]): Record<string, unknown> {
  return { type: 'object', properties, required }
}

/**
 * 三个工具共享同一文档作用域与注入点：确定性检查、视觉裁剪和候选生成分别由宿主回调实现，
 * 领域代码只负责输入校验、作用域绑定和输出边界，不在这里接触 Provider。
 */
export function createPreparationToolHandles(input: PreparationToolHandlesInput): readonly ToolHandle[] {
  const inspectScope = preparationScope({
    toolId: IMAGE_INSPECT_TOOL_ID,
    documents: input.documents,
    sourceArtworkAssetId: input.sourceArtworkAssetId,
    validate(value, document) {
      const parsed = parseScopeInput(preparationInspectInputSchema, value, IMAGE_INSPECT_TOOL_ID)
      requirePreparationDocument(document, parsed.projectVersionId)
      if (!subjectAssetIdsOf(document, input.sourceArtworkAssetId).has(parsed.subjectAssetId)) {
        throw new Error(`${IMAGE_INSPECT_TOOL_ID} subjectAssetId is not bound to the document`)
      }
    }
  })
  const observeScope = preparationScope({
    toolId: IMAGE_OBSERVE_TOOL_ID,
    documents: input.documents,
    sourceArtworkAssetId: input.sourceArtworkAssetId,
    validate(value, document) {
      const parsed = parseScopeInput(preparationObserveInputSchema, value, IMAGE_OBSERVE_TOOL_ID)
      requirePreparationDocument(document, parsed.projectVersionId)
      if (!subjectAssetIdsOf(document, input.sourceArtworkAssetId).has(parsed.subjectAssetId)) {
        throw new Error(`${IMAGE_OBSERVE_TOOL_ID} subjectAssetId is not bound to the document`)
      }
    }
  })
  const generateScope = preparationScope({
    toolId: IMAGE_GENERATE_TOOL_ID,
    documents: input.documents,
    sourceArtworkAssetId: input.sourceArtworkAssetId,
    validate(value, document) {
      const parsed = parseScopeInput(preparationGenerateInputSchema, value, IMAGE_GENERATE_TOOL_ID)
      requirePreparationDocument(document, parsed.projectVersionId)
      const planHash = stateString(document.state, 'planHash')
      if (planHash === null || parsed.planHash !== planHash) {
        throw new Error(`${IMAGE_GENERATE_TOOL_ID} planHash does not match the frozen document plan`)
      }
    }
  })
  const inspect = defineTool(
    {
      id: IMAGE_INSPECT_TOOL_ID,
      version: LIVE2D_PREPARATION_TOOL_VERSION,
      description: '读取冻结的立绘资产并返回确定性的适用性检查报告。',
      inputSchema: preparationInspectInputSchema,
      outputSchema: scriptAuditResultSchema,
      parametersJson: toolParameters(
        {
          projectVersionId: { type: 'string' },
          subjectAssetId: { type: 'string' }
        },
        ['projectVersionId', 'subjectAssetId']
      ),
      sideEffect: 'read',
      approval: 'never',
      scope: inspectScope,
      timeoutMs: READ_TIMEOUT_MS,
      maxOutputBytes: READ_MAX_OUTPUT_BYTES,
      concurrency: 'safe'
    },
    async (value, context) => input.inspect(value, { runId: context.runId, signal: context.signal })
  )
  const observe = defineTool(
    {
      id: IMAGE_OBSERVE_TOOL_ID,
      version: LIVE2D_PREPARATION_TOOL_VERSION,
      description: '按上限裁剪立绘局部并返回模型可读取的有界图片引用。',
      inputSchema: preparationObserveInputSchema,
      outputSchema: visionObserveResultSchema,
      parametersJson: toolParameters(
        {
          projectVersionId: { type: 'string' },
          subjectAssetId: { type: 'string' },
          cropIds: {
            type: 'array',
            items: { type: 'string', enum: [...PREPARATION_CROP_IDS] },
            minItems: 1,
            maxItems: PREPARATION_CROP_IDS.length
          }
        },
        ['projectVersionId', 'subjectAssetId', 'cropIds']
      ),
      sideEffect: 'read',
      approval: 'never',
      scope: observeScope,
      timeoutMs: READ_TIMEOUT_MS,
      maxOutputBytes: READ_MAX_OUTPUT_BYTES,
      concurrency: 'safe'
    },
    async (value, context) => input.observe(value, { runId: context.runId, signal: context.signal })
  )
  const generate = defineTool(
    {
      id: IMAGE_GENERATE_TOOL_ID,
      version: LIVE2D_PREPARATION_TOOL_VERSION,
      description: '按冻结的准备规格生成 1-4 张分层用立绘候选，外部副作用必须逐次审批。',
      inputSchema: preparationGenerateInputSchema,
      outputSchema: readyArtGenerationResultSchema,
      parametersJson: toolParameters(
        {
          projectVersionId: { type: 'string' },
          planHash: { type: 'string' },
          count: { type: 'integer', minimum: 1, maximum: 4, default: 1 }
        },
        ['projectVersionId', 'planHash']
      ),
      sideEffect: 'external',
      approval: 'always',
      scope: generateScope,
      timeoutMs: GENERATE_TIMEOUT_MS,
      maxOutputBytes: GENERATE_MAX_OUTPUT_BYTES,
      concurrency: 'exclusive'
    },
    async (value, context) => input.generate(value, { runId: context.runId, signal: context.signal })
  )
  return [inspect, observe, generate]
}

/** 角色板生成只读取文档中已经应用的提示词 hash，模型无法替换正文或伪造序号。 */
export function createLive2DBoardToolHandles(input: {
  documents: Pick<Live2DDocumentService, 'get'>
  generate: BoardGenerateCallback
}): readonly ToolHandle[] {
  const scope = preparationScope({
    toolId: LIVE2D_BOARD_GENERATE_TOOL_ID,
    documents: input.documents,
    sourceArtworkAssetId: () => '',
    validate(value, document) {
      const parsed = parseScopeInput(live2dBoardGenerateInputSchema, value, LIVE2D_BOARD_GENERATE_TOOL_ID)
      requirePreparationDocument(document, parsed.projectVersionId)
      const currentHash = stateString(document.state, 'boardPromptHash')
      if (currentHash === null || currentHash !== parsed.boardPromptHash) {
        throw new Error(`${LIVE2D_BOARD_GENERATE_TOOL_ID} boardPromptHash is stale`)
      }
    }
  })
  const generate = defineTool(
    {
      id: LIVE2D_BOARD_GENERATE_TOOL_ID,
      version: LIVE2D_PREPARATION_TOOL_VERSION,
      description: '按冻结的角色板提示词生成一张单角色主视图。',
      inputSchema: live2dBoardGenerateInputSchema,
      outputSchema: live2dBoardGenerationSchema,
      parametersJson: toolParameters(
        {
          projectVersionId: { type: 'string' },
          boardPromptHash: { type: 'string' },
          generationSeq: { type: 'integer', minimum: 1 },
          providerConnectionId: { type: 'string' },
          modelId: { type: 'string' },
          imageSize: { type: 'string' }
        },
        ['projectVersionId', 'boardPromptHash', 'generationSeq']
      ),
      sideEffect: 'external',
      approval: 'never',
      scope,
      timeoutMs: 900_000,
      maxOutputBytes: GENERATE_MAX_OUTPUT_BYTES,
      concurrency: 'exclusive'
    },
    async (value, context) => input.generate(value, { runId: context.runId, signal: context.signal })
  )
  return [generate]
}

/** 三段固定比例覆盖头、手、脚；坐标基于长边受限后的图像，裁剪成本始终有界。 */
const PREPARATION_CROP_BANDS: Record<PreparationCropId, { start: number; end: number }> = {
  head: { start: 0, end: 0.35 },
  hands: { start: 0.35, end: 0.7 },
  feet: { start: 0.7, end: 1 }
}

/**
 * 观察结果只落可读取的局部图资产：整图先按长边降到 1024 并统一为 PNG，
 * 再按请求顺序裁出固定区域。所有尺寸在首次落库前算好，低于资产下限的
 * 裁剪补透明边，既保证入库通过，也不会在中途失败后留下半套资产。
 */
export function createPreparationObserveCallback(input: {
  assets: Pick<AssetService, 'openContent' | 'ingestGenerated'>
}): ObserveCallback {
  return async (value, context) => {
    if (context.signal.aborted) throw new Error('aborted')
    const { bytes } = input.assets.openContent(value.subjectAssetId)
    const normalized = await sharp(bytes, { failOn: 'error' })
      .rotate()
      .ensureAlpha()
      .png()
      .toBuffer({ resolveWithObject: true })
    const longEdge = Math.max(normalized.info.width, normalized.info.height)
    const prepared =
      longEdge > OBSERVE_MAX_EDGE
        ? await sharp(normalized.data)
            .resize({ width: OBSERVE_MAX_EDGE, height: OBSERVE_MAX_EDGE, fit: 'inside' })
            .png()
            .toBuffer({ resolveWithObject: true })
        : normalized
    const width = prepared.info.width
    const height = prepared.info.height
    const plans = value.cropIds.map((cropId) => {
      const band = PREPARATION_CROP_BANDS[cropId]
      const top = Math.min(height - 1, Math.round(height * band.start))
      const bottom = Math.max(top + 1, Math.round(height * band.end))
      const cropHeight = Math.min(height - top, bottom - top)
      return {
        cropId,
        top,
        cropHeight,
        outputWidth: Math.max(width, MIN_IMAGE_DIMENSION),
        outputHeight: Math.max(cropHeight, MIN_IMAGE_DIMENSION)
      }
    })
    const crops: VisionObserveResult['crops'] = []
    for (const plan of plans) {
      if (context.signal.aborted) throw new Error('aborted')
      const extracted = await sharp(prepared.data)
        .extract({ left: 0, top: plan.top, width, height: plan.cropHeight })
        .png()
        .toBuffer()
      const cropBytes =
        plan.outputWidth === width && plan.outputHeight === plan.cropHeight
          ? extracted
          : await sharp(extracted)
              .extend({
                top: 0,
                bottom: plan.outputHeight - plan.cropHeight,
                left: 0,
                right: plan.outputWidth - width,
                background: { r: 0, g: 0, b: 0, alpha: 0 }
              })
              .png()
              .toBuffer()
      const ingested = await input.assets.ingestGenerated({
        bytes: cropBytes,
        mimeType: 'image/png',
        sourceRef: `live2d-observe:${context.runId}`,
        modelRef: 'crop'
      })
      crops.push({
        cropId: plan.cropId,
        assetId: ingested.asset.id,
        width: ingested.asset.width ?? plan.outputWidth,
        height: ingested.asset.height ?? plan.outputHeight,
        mediaType: 'image/png'
      })
    }
    return { schemaVersion: 'live2d-vision-observe/1', crops }
  }
}
