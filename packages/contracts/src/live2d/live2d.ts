import { z } from 'zod'
import { layerOperationsSchema, type LayerOperation } from './live2d-layer-operations'

/** 每个 Live2D 版本固定三个可编辑文档，语义由 kind 区分而不是各自建版本。 */
export const LIVE2D_DOCUMENT_KINDS = ['preparation', 'layers', 'rig'] as const

export type Live2DDocumentKind = (typeof LIVE2D_DOCUMENT_KINDS)[number]

/** 阶段按制作顺序推进，前向逐阶段确认；允许回退修正，包括已交付版本。 */
export const LIVE2D_STAGES = ['preparation', 'layers', 'psd', 'rig', 'handoff_ready', 'handed_off'] as const

export type Live2DStage = (typeof LIVE2D_STAGES)[number]

/** 每个文档只保留最近的编辑操作，更早的操作不能再参与 undo/redo。 */
export const LIVE2D_EDIT_HISTORY_LIMIT = 50

const entityIdSchema = z.string().min(1).max(64)
const documentStateSchema = z.record(z.string(), z.unknown())
const live2dStageSchema = z.enum(LIVE2D_STAGES)

export const createLive2DProjectInputSchema = z
  .object({
    title: z.string().trim().min(1).max(100).optional()
  })
  .strict()

export const createLive2DProjectVersionInputSchema = z
  .object({
    sourceArtVersionId: entityIdSchema,
    allowDuplicateSource: z.boolean().default(false)
  })
  .strict()

export const openLive2DProjectVersionInputSchema = z
  .object({
    versionId: entityIdSchema
  })
  .strict()

export const setLive2DStageInputSchema = z
  .object({
    stage: live2dStageSchema
  })
  .strict()

/** 图层文档可随整份状态提交本批声明式操作；旧调用方只发 state 仍然有效。 */
export const patchLive2DDocumentInputSchema = z
  .object({
    state: documentStateSchema,
    operations: layerOperationsSchema.optional()
  })
  .strict()

/** 构建请求只提交绑定阶段确认的 PSD 与画布映射，其余输入从冻结文档读取。 */
export const startModelBuildInputSchema = z
  .object({
    bindingReadyPsdAssetId: z.string().regex(/^psd_[0-9A-HJKMNP-TV-Z]{26}$/),
    canvasTransform: documentStateSchema
  })
  .strict()

export type StartModelBuildInput = z.infer<typeof startModelBuildInputSchema>

/** 单个体验探针以通过标记为准，其余字段作为证据原样保存。 */
export const live2dStageProbeSchema = z
  .object({
    passed: z.boolean(),
    required: z.boolean().default(false)
  })
  .passthrough()

/** 运行时读到的参数集合是交付门禁的证据：静态导出只声明部分组，真实参数以 moc 为准。 */
export const LIVE2D_STAGE_PARAMETER_ID_LIMIT = 2048

/** 参数证据既可以作为独立探针数组，也可以与探针同级的显式字段提交。 */
const stageProbeValueSchema = z.union([
  live2dStageProbeSchema,
  z.array(z.string().min(1).max(64)).max(LIVE2D_STAGE_PARAMETER_ID_LIMIT)
])

export const recordModelStageValidationInputSchema = z
  .object({
    modelLoaded: z.boolean(),
    idlePassed: z.boolean(),
    probes: z.record(z.string().min(1).max(64), stageProbeValueSchema).default({}),
    parameterIds: z.array(z.string().min(1).max(64)).max(LIVE2D_STAGE_PARAMETER_ID_LIMIT).default([])
  })
  .strict()

export type RecordModelStageValidationInput = z.infer<typeof recordModelStageValidationInputSchema>

export const markHandoffReadyInputSchema = z
  .object({
    buildId: z.string().regex(/^bld_[0-9A-HJKMNP-TV-Z]{26}$/)
  })
  .strict()

export type MarkHandoffReadyInput = z.infer<typeof markHandoffReadyInputSchema>

export interface Live2DProjectDto {
  id: string
  artProjectId: string
  title: string
  activeVersionId: string | null
  createdAt: number
  updatedAt: number
  rowVersion: number
}

export interface Live2DProjectVersionDto {
  id: string
  live2dProjectId: string
  parentVersionId: string | null
  sourceArtVersionId: string
  sourceArtVersionNumber: number
  versionNumber: number
  stage: Live2DStage
  createdAt: number
  updatedAt: number
  rowVersion: number
}

export interface Live2DDocumentDto {
  id: string
  live2dProjectVersionId: string
  kind: Live2DDocumentKind
  state: Record<string, unknown>
  contentHash: string
  createdAt: number
  updatedAt: number
  rowVersion: number
}

export interface Live2DEditOperationDto {
  id: string
  documentId: string
  sequence: number
  source: 'manual' | 'ai'
  status: 'applied' | 'undone' | 'discarded'
  resultRowVersion: number
  createdAt: number
  undoneAt: number | null
}

export interface Live2DEditRunDto {
  id: string
  agentRunId: string
  /** 同一 run 内子任务结果 id；传统一对一候选为 'default'。 */
  resultId: string
  documentId: string
  intent: string
  operationSource: 'manual' | 'ai'
  status: 'preview_ready' | 'accepted' | 'rejected' | 'stale' | 'failed'
  proposalSchema: string
  proposalHash: string
  baseRowVersion: number
  baseContentHash: string
  context: Record<string, unknown>
  candidateState: Record<string, unknown> | null
  /** 补层候选的增量操作；传统整份文档候选为 null。 */
  candidateOperations: LayerOperation[] | null
  beforeAssetIds: string[]
  afterAssetIds: string[]
  evidence: Record<string, unknown>
  createdAt: number
  finishedAt: number | null
}

export interface ModelBuildDto {
  id: string
  live2dProjectVersionId: string
  sourceKind: 'binder' | 'external_import'
  bindingReadyPsdAssetId: string | null
  preparationDocumentHash: string
  layerState: Record<string, unknown>
  rigState: Record<string, unknown>
  canvasTransform: Record<string, unknown>
  inputManifest: Record<string, unknown>
  inputHash: string
  binderVersion: string
  status: 'queued' | 'running' | 'validation_pending' | 'handoff_ready' | 'failed' | 'unknown_outcome'
  stageValidation: Record<string, unknown>
  jobId: string
  rowVersion: number
  createdAt: number
  finishedAt: number | null
}
