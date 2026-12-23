import { z } from 'zod'
import type { RefinementCtx } from 'zod'
import type { FileSource } from '../agent/files'
import type { WebSource } from '../agent/web'
import {
  imageSizeSchema,
  materialRoleSchema,
  promptRequirementSchema,
  providerCapabilitiesSchema
} from '../prompt/prompt'
import type { MaterialRole, PromptOperation, PromptRequirement, PromptSpecV2 } from '../prompt/prompt'
import type { PromptReference } from '../prompt/prompt-reference'
import { characterBriefContentSchema } from '../character/character-brief'
import { providerBaseUrlSchema, providerSecretRefSchema } from '../provider/provider-shared'
import { providerPresetIdSchema, providerModelProfilesSchema } from '../provider/provider-catalog'
import type { ProviderModelProfile, ProviderPresetId } from '../provider/provider-catalog'

/**
 * HTTP 输入 schema 与响应 DTO 的唯一事实源。
 * 请求体一律 .strict() 拒绝未知字段，是 server 路由与 desktop 客户端共用的校验边界。
 */

const title = z.string().trim().min(1).max(100)
const description = z.string().max(4000)
const assetId = z.string().regex(/^ast_[0-9A-HJKMNP-TV-Z]{26}$/)
const characterBriefVersionId = z.string().regex(/^cbv_[0-9A-HJKMNP-TV-Z]{26}$/)

export const createCharacterInputSchema = z
  .object({
    title,
    summary: z.string().max(2000).optional()
  })
  .strict()

export const updateCharacterInputSchema = z
  .object({
    title: title.optional(),
    summary: z.string().max(2000).nullable().optional()
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: 'patch is empty' })

export const createArtProjectInputSchema = z
  .object({
    title,
    description: description.optional()
  })
  .strict()

export const updateArtProjectInputSchema = z
  .object({
    title: title.optional(),
    description: description.nullable().optional()
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: 'patch is empty' })

const materialFields = {
  role: materialRoleSchema,
  note: z.string().max(1000).default(''),
  weight: z.number().min(0.1).max(2).default(1),
  locked: z.boolean().default(false),
  sortOrder: z.number().int().nonnegative().max(500)
}

const partName = z.string().trim().min(1).max(80)
const fileField = z.string().regex(/^file_[A-Za-z0-9_-]{1,60}$/)

export const promptInputMaterialRefSchema = z
  .object({
    ...materialFields,
    partName,
    assetId
  })
  .strict()

export const promptInputMaterialUploadSchema = z
  .object({
    ...materialFields,
    partName,
    assetId: assetId.optional(),
    fileField: fileField.optional()
  })
  .strict()
  .refine((value) => Boolean(value.assetId) !== Boolean(value.fileField), {
    message: 'material needs exactly one of assetId or fileField',
    path: ['assetId']
  })

/** 提示词输入的公共字段：角色设定可用正文或直接引用已确认版本，二者互斥。 */
const promptInputBaseShape = {
  characterBrief: characterBriefContentSchema.optional(),
  characterBriefVersionId: characterBriefVersionId.optional(),
  globalNotes: z.string().max(8000).optional(),
  requirements: z.array(promptRequirementSchema).max(200).default([])
}

interface InitialInputMaterialFields {
  partName?: string | undefined
  fileField?: string | undefined
}

interface InitialInputValue {
  characterBrief?: unknown
  characterBriefVersionId?: string | undefined
  requirements?: ReadonlyArray<{ id?: unknown }> | undefined
  materials: ReadonlyArray<InitialInputMaterialFields>
}

/**
 * 初始提示词输入的跨字段校验。
 * 角色设定正文与版本引用不能同时给，且二者至少有一个或附带一张参考图；
 * 需求 id、partName 与 fileField 各自去重，避免同一素材被重复注入。
 */
function validateInitialInput(value: InitialInputValue, ctx: RefinementCtx): void {
  if (value.characterBrief && value.characterBriefVersionId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'provide either characterBrief or characterBriefVersionId, not both',
      path: ['characterBriefVersionId']
    })
  }
  if (!value.characterBrief && !value.characterBriefVersionId && value.materials.length === 0) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'a character brief or at least one reference is required',
      path: ['materials']
    })
  }
  const requirementIds = new Set<string>()
  for (const requirement of value.requirements ?? []) {
    if (typeof requirement.id !== 'string') continue
    if (requirementIds.has(requirement.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'duplicate requirement id',
        path: ['requirements']
      })
    }
    requirementIds.add(requirement.id)
  }
  const partNames = new Set<string>()
  const fileFields = new Set<string>()
  value.materials.forEach((material, index) => {
    if (typeof material.partName === 'string') {
      if (partNames.has(material.partName)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'duplicate partName',
          path: ['materials', index, 'partName']
        })
      }
      partNames.add(material.partName)
    }
    if (typeof material.fileField === 'string') {
      if (fileFields.has(material.fileField)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'duplicate fileField',
          path: ['materials', index, 'fileField']
        })
      }
      fileFields.add(material.fileField)
    }
  })
}

export const promptInputMultipartMetadataSchema = z
  .object({
    ...promptInputBaseShape,
    materials: z.array(promptInputMaterialUploadSchema).max(14).default([])
  })
  .strict()
  .superRefine(validateInitialInput)

export const promptInputMetadataSchema = z
  .object({
    ...promptInputBaseShape,
    materials: z.array(promptInputMaterialRefSchema).max(14).default([])
  })
  .strict()
  .superRefine(validateInitialInput)

/**
 * 新建供应商连接：明文密钥不入库，只传 secretRef。
 * 目录创建使用 models 与 defaultModelId；旧单模型调用仍可传 model 与 capabilities，
 * 由服务端生成单模型目录。
 */
export const createProviderConnectionInputSchema = z
  .object({
    label: z.string().trim().min(1).max(80),
    kind: z.enum(['chat', 'image']),
    adapter: z.enum(['openai-compatible', 'seedream', 'mock']),
    baseUrl: providerBaseUrlSchema.optional(),
    model: z.string().min(1).max(200).optional(),
    secretRef: providerSecretRefSchema.optional(),
    enabled: z.boolean().default(true),
    capabilities: providerCapabilitiesSchema.optional(),
    presetId: providerPresetIdSchema.optional(),
    models: providerModelProfilesSchema.optional(),
    defaultModelId: z.string().trim().min(1).max(200).optional()
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.models === undefined && value.capabilities === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['capabilities'],
        message: 'capabilities are required for single-model connections'
      })
    }
  })

export const updateProviderConnectionInputSchema = z
  .object({
    label: z.string().trim().min(1).max(80).optional(),
    baseUrl: providerBaseUrlSchema.nullable().optional(),
    secretRef: providerSecretRefSchema.nullable().optional(),
    enabled: z.boolean().optional(),
    models: providerModelProfilesSchema.optional(),
    defaultModelId: z.string().trim().min(1).max(200).nullable().optional()
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: 'patch is empty' })

/** 连通性探测默认不发起计费请求，需调用方显式允许。 */
export const providerProbeInputSchema = z
  .object({
    allowBillableRequest: z.boolean().default(false)
  })
  .strict()

export const providerProbeDtoSchema = z
  .object({
    ok: z.literal(true),
    kind: z.enum(['chat', 'image']),
    adapter: z.enum(['openai-compatible', 'seedream', 'mock']),
    model: z.string().max(200).nullable(),
    latencyMs: z.number().int().nonnegative(),
    checkedAt: z.number().int().nonnegative(),
    billable: z.boolean()
  })
  .strict()
  .superRefine((value, context) => {
    const compatible =
      (value.kind === 'chat' && (value.adapter === 'openai-compatible' || value.adapter === 'mock')) ||
      (value.kind === 'image' && (value.adapter === 'seedream' || value.adapter === 'mock'))
    if (!compatible) {
      context.addIssue({
        code: 'custom',
        path: ['adapter'],
        message: 'adapter is incompatible with provider kind'
      })
    }
  })

export const createGenerationInputSchema = z
  .object({
    promptVersionId: z.string().min(1).max(64),
    baseArtVersionId: z.string().min(1).max(64).nullable().optional(),
    providerConnectionId: z.string().min(1).max(64),
    modelId: z.string().min(1).max(200).optional(),
    count: z.number().int().min(1).max(8).default(1),
    size: imageSizeSchema.optional(),
    seed: z.number().int().min(0).max(2_147_483_647).nullable().optional(),
    includeBaseArtworkReference: z.boolean().default(false)
  })
  .strict()

export const promptReverseInputSchema = z
  .object({
    providerConnectionId: z.string().min(1).max(64),
    modelId: z.string().min(1).max(200).optional(),
    inputSubmissionId: z.string().min(1).max(64).optional()
  })
  .strict()

export const promptSuggestionInputSchema = z
  .object({
    providerConnectionId: z.string().min(1).max(64),
    modelId: z.string().min(1).max(200).optional(),
    intent: z.string().trim().min(1).max(2000)
  })
  .strict()

export const applyPromptReverseInputSchema = z
  .object({
    blockIds: z.array(z.string().min(1).max(100)).min(1).max(200).optional()
  })
  .strict()

export const promptReverseResultStatusSchema = z.enum(['ready', 'applied', 'discarded'])
export const listPromptReverseResultsQuerySchema = z
  .object({
    status: promptReverseResultStatusSchema.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(50)
  })
  .strict()

/** 接受建议须带当前草稿 rowVersion，用于校验后写；operationIndexes 省略表示接受全部。 */
export const acceptSuggestionInputSchema = z
  .object({
    expectedDraftRowVersion: z.number().int().positive().nullable(),
    operationIndexes: z.array(z.number().int().nonnegative()).min(1).max(200).optional()
  })
  .strict()
  .refine(
    (value) =>
      value.operationIndexes === undefined ||
      new Set(value.operationIndexes).size === value.operationIndexes.length,
    { message: 'operationIndexes must be unique' }
  )

export const createManualArtVersionInputSchema = z
  .object({
    assetId,
    promptVersionId: z.string().min(1).max(64).optional()
  })
  .strict()

export const activateArtVersionInputSchema = z
  .object({
    reason: z.enum(['switch', 'rollback'])
  })
  .strict()

export const artVersionListQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(100).default(50)
  })
  .strict()

export const generationListQuerySchema = z
  .object({
    limit: z.coerce.number().int().min(1).max(50).default(20)
  })
  .strict()

export const acceptGenerationCandidateInputSchema = z
  .object({
    expectedActiveArtVersionId: z.string().min(1).max(64).nullable()
  })
  .strict()

export const createForkInputSchema = z
  .object({
    title,
    branchLabel: z.string().trim().min(1).max(80),
    description: description.optional()
  })
  .strict()

export const patchForkInputSchema = z
  .object({
    branchLabel: z.string().trim().min(1).max(80).optional(),
    detach: z.literal(true).optional()
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, { message: 'patch is empty' })

export const characterLineageQuerySchema = z
  .object({
    characterId: z.string().min(1).max(64)
  })
  .strict()

export const createBackupInputSchema = z.object({}).strict()

export const characterBackupIdSchema = z.string().regex(/^bkp_[0-9A-HJKMNP-TV-Z]{26}$/)

export interface CharacterBackupDto {
  id: string
  characterId: string
  jobId: string
  formatVersion: 1
  status:
    | 'queued'
    | 'leased'
    | 'running'
    | 'waiting_user'
    | 'succeeded'
    | 'failed'
    | 'retrying'
    | 'cancelled'
    | 'unknown_outcome'
  createdAt: number
  completedAt: number | null
  fileSize: number | null
  sha256: string | null
  downloadPath: string | null
  errorCode: string | null
}

/**
 * 新建草稿的来源三选一：empty 为空白草稿，version 从指定版本派生，active_version 从当前激活版本派生。
 * 派生会复制来源内容，但草稿本身可变且带独立 revision。
 */
export const createDraftInputSchema = z.discriminatedUnion('from', [
  z.object({ from: z.literal('active_version') }).strict(),
  z.object({ from: z.literal('empty') }).strict(),
  z
    .object({
      from: z.literal('version'),
      versionId: z.string().min(1).max(64)
    })
    .strict()
])

export const commitPromptDraftInputSchema = z
  .object({
    acknowledgeUncoveredRequirements: z.boolean().default(false)
  })
  .strict()

export const emptyBodySchema = z.object({}).strict()

export type CreateCharacterInput = z.infer<typeof createCharacterInputSchema>
export type CreateArtProjectInput = z.infer<typeof createArtProjectInputSchema>
export type PromptInputMetadata = z.infer<typeof promptInputMetadataSchema>
export type PromptInputMultipartMetadata = z.infer<typeof promptInputMultipartMetadataSchema>
export type CreateProviderConnectionInput = z.infer<typeof createProviderConnectionInputSchema>
export type UpdateProviderConnectionInput = z.infer<typeof updateProviderConnectionInputSchema>
export type ProviderProbeInput = z.infer<typeof providerProbeInputSchema>
export type ProviderProbeDto = z.infer<typeof providerProbeDtoSchema>
export type CreateGenerationInput = z.infer<typeof createGenerationInputSchema>
export type CreateForkInput = z.infer<typeof createForkInputSchema>
export type PatchForkInput = z.infer<typeof patchForkInputSchema>

export type ArtProjectStage =
  | 'idea_draft'
  | 'prompt_draft'
  | 'prompt_ready'
  | 'generating'
  | 'candidate_review'
  | 'art_version_active'
  | 'live2d_pending'
  | 'blocked'

export type JobStatus =
  | 'queued'
  | 'leased'
  | 'running'
  | 'waiting_user'
  | 'succeeded'
  | 'failed'
  | 'retrying'
  | 'cancelled'
  | 'unknown_outcome'

export interface CharacterDto {
  id: string
  title: string
  summary: string | null
  activeBriefVersionId: string | null
  createdAt: number
  updatedAt: number
  rowVersion: number
}

export interface ArtProjectForkSlice {
  forkId: string
  parentArtProjectId: string
  rootArtProjectId: string
  sourceKind: 'prompt_version' | 'art_version'
  sourceVersionId: string
  branchLabel: string
  status: 'active' | 'detached'
  parentDeleted: boolean
}

export interface ArtProjectDto {
  id: string
  characterId: string
  title: string
  description: string | null
  stage: ArtProjectStage
  activeVersionId: string | null
  activePromptVersionId: string | null
  forkedFrom: ArtProjectForkSlice | null
  createdAt: number
  updatedAt: number
  rowVersion: number
  deletedAt: number | null
}

export interface ForkLinkDto {
  id: string
  childArtProjectId: string
  parentArtProjectId: string
  rootArtProjectId: string
  sourceKind: 'prompt_version' | 'art_version'
  sourceVersionId: string
  sourceHash: string
  branchLabel: string
  status: 'active' | 'detached'
  createdAt: number
  detachedAt: number | null
}

export interface LineageNodeDto {
  artProject: ArtProjectDto
  fork: ForkLinkDto | null
  parentDeleted: boolean
  children: LineageNodeDto[]
}

export interface CharacterLineageDto {
  characterId: string
  roots: LineageNodeDto[]
}

export interface JobDto {
  id: string
  type: string
  status: JobStatus
  attempts: number
  maxAttempts: number
  progress: number | null
  errorCode: string | null
  errorMessage: string | null
  result: unknown
  cancelRequested: boolean
  createdAt: number
  updatedAt: number
}

export interface JobEventDto {
  id: string
  seq: number
  type: 'log' | 'progress' | 'done' | 'error'
  payload: unknown
  createdAt: number
}

export interface AssetDto {
  id: string
  sha256: string
  mediaType: 'image/png' | 'image/jpeg' | 'image/webp'
  byteSize: number
  width: number | null
  height: number | null
  createdAt: number
}

export interface ProviderConnectionDto {
  id: string
  label: string
  kind: 'chat' | 'image'
  adapter: 'openai-compatible' | 'seedream' | 'mock'
  baseUrl: string | null
  presetId: ProviderPresetId | null
  defaultModelId: string | null
  enabled: boolean
  models: ProviderModelProfile[]
  modelsRefreshedAt: number | null
  hasSecret: boolean
  createdAt: number
  updatedAt: number
  rowVersion: number
}

export interface PromptDraftDto {
  id: string
  artProjectId: string
  revision: number
  status: 'active' | 'committed' | 'superseded'
  state: PromptSpecV2
  contentHash: string
  inputSubmissionId: string | null
  baseVersionId: string | null
  rowVersion: number
  updatedAt: number
}

export interface PromptInputMaterialDto {
  id: string
  assetId: string
  role: MaterialRole
  note: string
  weight: number
  locked: boolean
  sortOrder: number
}

export interface PromptInputSubmissionDto {
  id: string
  artProjectId: string
  draftId: string
  revision: number
  characterBriefVersionId: string | null
  globalNotes: string
  requirements: PromptRequirement[]
  materials: PromptInputMaterialDto[]
}

export interface PromptVersionSummary {
  id: string
  versionNumber: number
  parentVersionId: string | null
  contentHash: string
  createdAt: number
}

export interface PromptVersionDto extends PromptVersionSummary {
  artProjectId: string
  inputSubmissionId: string
  characterBriefVersionId: string | null
  state: PromptSpecV2
  references: PromptReference[]
}

export interface PromptWorkspaceDto {
  artProjectId: string
  activeDraft: PromptDraftDto | null
  activePromptVersion: PromptVersionDto | null
  latestSubmission: PromptInputSubmissionDto | null
  versions: PromptVersionSummary[]
}

export interface PromptInputResult {
  submission: PromptInputSubmissionDto
  draft: PromptDraftDto
  warnings: string[]
}

export type PromptReverseResultStatus = 'ready' | 'applied' | 'discarded'

export interface PromptReverseResultDto {
  id: string
  agentRunId: string
  artProjectId: string
  inputSubmissionId: string
  baseDraftId: string
  baseDraftRevision: number
  baseDraftRowVersion: number
  baseContentHash: string
  state: PromptSpecV2 | null
  contentHash: string
  status: PromptReverseResultStatus
  createdAt: number
}

export type PromptSuggestionStatus = 'proposed' | 'accepted' | 'rejected' | 'stale'

export interface PromptSuggestionDto {
  webSources?: WebSource[]
  fileSources?: FileSource[]
  id: string
  artProjectId: string
  agentRunId: string
  baseKind: 'prompt_version' | 'prompt_draft'
  baseVersionId: string | null
  baseDraftId: string | null
  baseDraftRevision: number | null
  baseDraftRowVersion: number | null
  baseContentHash: string
  operations: PromptOperation[]
  warnings: string[]
  intent: string
  status: PromptSuggestionStatus
  acceptedDraftId: string | null
  acceptedDraftRevision: number | null
  createdAt: number
  resolvedAt: number | null
}

export interface ArtVersionDto {
  id: string
  artProjectId: string
  versionNumber: number
  artworkAssetId: string
  promptVersionId: string
  generationId: string | null
  parentVersionId: string | null
  originVersionId: string | null
  sourceKind: 'generated' | 'manual_upload' | 'fork_seed'
  source: Record<string, unknown>
  validation: Record<string, unknown>
  canvasTransform: Record<string, unknown>
  contentHash: string
  createdAt: number
}

export interface ArtVersionListDto {
  items: ArtVersionDto[]
  activeVersionId: string | null
}

export interface ArtVersionMutationDto {
  artVersion: ArtVersionDto
  artProject: ArtProjectDto
}

export interface GenerationCandidateDto {
  id: string
  generationId: string
  assetId: string
  asset: AssetDto | null
  status: 'ready' | 'accepted' | 'rejected' | 'expired'
  validation: Record<string, unknown>
  acceptedArtVersionId: string | null
  createdAt: number
}

export interface GenerationDto {
  id: string
  artProjectId: string
  promptVersionId: string
  baseArtVersionId: string | null
  providerConnectionId: string | null
  modelId: string | null
  agentRunId: string
  status: JobStatus
  attempts: number
  errorCode: string | null
  errorMessage: string | null
  progress: number | null
  count: number
  size: string
  seed: number | null
  droppedBlockIds: string[]
  compiledWarnings: string[]
  request: unknown
  requestHash: string
  candidates: GenerationCandidateDto[]
  createdAt: number
  updatedAt: number
}

export interface CreateGenerationResultDto {
  generationId: string
  runId: string
  requestHash: string
  baseArtVersionId: string | null
  referenceAssetIds: string[]
  references: unknown
  warnings: string[]
}

export interface ForkResultDto {
  fork: ForkLinkDto
  childArtProject: ArtProjectDto
  seedPromptVersion: PromptVersionDto
  seedArtVersion: ArtVersionDto | null
}

export interface ForkLinkMutationDto {
  fork: ForkLinkDto
  childArtProject: ArtProjectDto
}
