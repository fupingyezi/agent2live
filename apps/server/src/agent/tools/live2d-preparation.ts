import { z } from 'zod'
import { SUITABILITY_CHECK_IDS, suitabilityCheckSchema } from '@agent2live/contracts'
import { defineTool, type ToolHandle, type ToolScope } from '@agent2live/agent-runtime'
import type { Live2DDocumentService } from '../../live2d/documents'

/** 工具回调只拿到 run 标识：证据归属由 run 承载，回调实现不自行读写运行表。 */
export interface PreparationToolContext {
  runId: string
}

/** 三个工具都只在 run 固定的 Live2D 文档上工作。 */
export const LIVE2D_PREPARATION_SCOPE_KIND = 'live2dDocument'

export const LIVE2D_PREPARATION_TOOL_VERSION = '1.0.0'

export const IMAGE_INSPECT_TOOL_ID = 'image.inspect'

export const IMAGE_OBSERVE_TOOL_ID = 'image.observe'

export const IMAGE_GENERATE_TOOL_ID = 'image.generate'

const READ_TIMEOUT_MS = 120_000

const READ_MAX_OUTPUT_BYTES = 1024 * 1024

const GENERATE_TIMEOUT_MS = 300_000

const GENERATE_MAX_OUTPUT_BYTES = 64 * 1024

const entityIdSchema = z.string().min(1).max(64)

const hashSchema = z.string().regex(/^[0-9a-f]{64}$/)

export const preparationInspectInputSchema = z
  .object({
    projectVersionId: entityIdSchema,
    subjectAssetId: entityIdSchema
  })
  .strict()

export type PreparationInspectInput = z.infer<typeof preparationInspectInputSchema>

export const preparationObserveInputSchema = z
  .object({
    projectVersionId: entityIdSchema,
    subjectAssetId: entityIdSchema,
    cropIds: z.array(entityIdSchema).min(1).max(8)
  })
  .strict()

export type PreparationObserveInput = z.infer<typeof preparationObserveInputSchema>

export const preparationGenerateInputSchema = z
  .object({
    projectVersionId: entityIdSchema,
    planHash: hashSchema,
    count: z.number().int().min(2).max(4)
  })
  .strict()

export type PreparationGenerateInput = z.infer<typeof preparationGenerateInputSchema>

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
    providerVersion: z.string().max(100)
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

export interface PreparationToolHandlesInput {
  inspect: InspectCallback
  observe: ObserveCallback
  generate: GenerateCallback
  documents: Pick<Live2DDocumentService, 'get'>
}

/**
 * 绑定只由宿主按 run 的 scope 与文档当前 hash 解析：工具输入里的资产引用不能改变作用域，
 * 文档被改写后基底比对会先于审批拒绝调用。
 */
function preparationScope(documents: Pick<Live2DDocumentService, 'get'>): ToolScope {
  return {
    kinds: [LIVE2D_PREPARATION_SCOPE_KIND],
    requiresBase: true,
    async resolveBinding(_input, context) {
      if (context.run.scope.kind !== LIVE2D_PREPARATION_SCOPE_KIND) {
        throw new Error('live2d preparation tools require a live2dDocument run scope')
      }
      const document = documents.get(context.run.scope.id)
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

function toolParameters(properties: Record<string, unknown>, required: string[]): Record<string, unknown> {
  return { type: 'object', properties, required }
}

/**
 * 三个工具共享同一文档作用域与注入点：确定性检查、视觉裁剪和候选生成分别由宿主回调实现，
 * 领域代码只负责输入校验、作用域绑定和输出边界，不在这里接触 Provider。
 */
export function createPreparationToolHandles(input: PreparationToolHandlesInput): readonly ToolHandle[] {
  const scope = preparationScope(input.documents)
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
      scope,
      timeoutMs: READ_TIMEOUT_MS,
      maxOutputBytes: READ_MAX_OUTPUT_BYTES,
      concurrency: 'safe'
    },
    async (value, context) => input.inspect(value, { runId: context.runId })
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
          cropIds: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 8 }
        },
        ['projectVersionId', 'subjectAssetId', 'cropIds']
      ),
      sideEffect: 'read',
      approval: 'never',
      scope,
      timeoutMs: READ_TIMEOUT_MS,
      maxOutputBytes: READ_MAX_OUTPUT_BYTES,
      concurrency: 'safe'
    },
    async (value, context) => input.observe(value, { runId: context.runId })
  )
  const generate = defineTool(
    {
      id: IMAGE_GENERATE_TOOL_ID,
      version: LIVE2D_PREPARATION_TOOL_VERSION,
      description: '按冻结的准备规格生成 2-4 张分层用立绘候选，外部副作用必须逐次审批。',
      inputSchema: preparationGenerateInputSchema,
      outputSchema: readyArtGenerationResultSchema,
      parametersJson: toolParameters(
        {
          projectVersionId: { type: 'string' },
          planHash: { type: 'string' },
          count: { type: 'integer', minimum: 2, maximum: 4 }
        },
        ['projectVersionId', 'planHash', 'count']
      ),
      sideEffect: 'external',
      approval: 'always',
      scope,
      timeoutMs: GENERATE_TIMEOUT_MS,
      maxOutputBytes: GENERATE_MAX_OUTPUT_BYTES,
      concurrency: 'exclusive'
    },
    async (value, context) => input.generate(value, { runId: context.runId })
  )
  return [inspect, observe, generate]
}
