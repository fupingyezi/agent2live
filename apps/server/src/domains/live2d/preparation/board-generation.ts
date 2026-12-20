import type Database from 'better-sqlite3'
import {
  LIVE2D_BOARD_GENERATION_SCHEMA,
  boardReferenceAssetsSchema,
  hashCanonical,
  live2dBoardGenerationSchema,
  targetRequirementsSchema,
  type BoardReferenceAsset,
  type Live2DBoardGeneration,
  type Live2DDocumentDto,
  type ProviderModelSelection
} from '@agent2live/contracts'
import { AgentRuntimeError, type AgentHarness, type AgentRunRecord } from '@agent2live/agent-runtime'
import { ProviderError, type ImageProvider } from '@agent2live/providers'
import { LIVE2D_BOARD_GENERATE_AGENT_ID, LIVE2D_PREPARATION_DEFINITION_VERSION } from './agent-definitions'
import { LIVE2D_DOCUMENT_AGENT_SCOPE } from '../scope'
import { AppError } from '../../../platform/errors'
import type { AssetService } from '../../../platform/services/assets'
import type { Clock } from '../../../platform/services/clock'
import type { ProviderConnectionService } from '../../provider'
import type { ProviderRegistry } from '../../provider'
import type { RequestIds } from '../../../platform/services/request-ids'
import type { Live2DDocumentService } from '../documents'
import type { Live2DEditRunService } from '../edit-runs'
import type { Live2DProjectService } from '../projects'
import { requireImageSelection, portraitImageSize } from '../image-selection'
import { live2dBoardPromptHash } from './board-prompt'
import { parseBoardPromptSections, type BoardReferencePrompt } from './board-prompt-sections'
import { watchAgentRunUntilTerminal } from '../../../application/agent/watch'
import { generateValidatedImages } from '../../../application/agent/image-provider'

export function boardGenerationSourceRef(runId: string): string {
  return `live2d-board:${runId}`
}

/** 手工上传的来源只存在于准备文档，生成时必须优先于版本固定来源。 */
export function boardSourceAssetId(state: Record<string, unknown>, fallback: string): string {
  const source = state.source
  if (source !== null && typeof source === 'object' && !Array.isArray(source)) {
    const uploaded = source as Record<string, unknown>
    if (uploaded.kind === 'uploaded_asset') {
      const assetId = stringOf(uploaded.assetId)
      if (assetId !== null) return assetId
    }
  }
  return fallback
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

export interface BoardGenerationInput {
  boardPromptHash: string
  model?:
    | {
        connectionId: string
        modelId: string
      }
    | undefined
  size?: string | undefined
}

export interface BoardGenerationServiceDeps {
  db: Database.Database
  clock: Clock
  projects: Live2DProjectService
  documents: Live2DDocumentService
  editRuns: Pick<Live2DEditRunService, 'recordCandidate'>
  connections: Pick<ProviderConnectionService, 'list' | 'resolveModel'>
  agent: Pick<AgentHarness, 'createRun' | 'getRun'>
}

/** 每个运行产出一组角色板候选（主图与参考图），接受后才替换当前角色板。 */
export class BoardGenerationService {
  constructor(private readonly deps: BoardGenerationServiceDeps) {}

  async generate(
    documentId: string,
    input: BoardGenerationInput,
    idempotencyKey: string,
    ids: RequestIds = { requestId: 'board-generation', traceId: 'board-generation' }
  ): Promise<{ agentRunId: string }> {
    const document = this.requirePreparationDocument(documentId)
    const currentHash = stringOf(document.state.boardPromptHash)
    if (currentHash === null || currentHash !== input.boardPromptHash) {
      throw new AppError('REQUEST_INVALID', { reason: 'boardPromptHash does not match current prompt' })
    }
    const prompt = stringOf(document.state.boardPrompt)
    if (prompt === null || live2dBoardPromptHash(prompt) !== input.boardPromptHash) {
      throw new AppError('REQUEST_INVALID', { reason: 'stored boardPromptHash is inconsistent' })
    }
    const generationSeq = this.nextGenerationSeq(document)
    const target = targetRequirementsSchema.safeParse(document.state.target)
    const bodyRange = target.success && target.data.bodyRange === 'full_body' ? 'full_body' : 'other'
    const selection =
      input.model === undefined
        ? null
        : this.deps.connections.resolveModel(input.model.connectionId, 'image', input.model.modelId)
    let imageSize: string | null = null
    if (selection !== null) {
      const image = selection.capabilities.image
      if (!image) throw new AppError('PROVIDER_CAPABILITY_UNSUPPORTED', { capability: 'image' })
      imageSize = input.size ?? portraitImageSize(selection, bodyRange)
      if (!image.sizes.includes(imageSize)) {
        throw new AppError('REQUEST_INVALID', {
          reason: `image size ${imageSize} is not supported by the selected model`
        })
      }
    } else if (input.size !== undefined) {
      throw new AppError('REQUEST_INVALID', { reason: 'image size requires an explicit image model' })
    }
    let run: AgentRunRecord
    try {
      run = await this.deps.agent.createRun({
        definitionId: LIVE2D_BOARD_GENERATE_AGENT_ID,
        definitionVersion: LIVE2D_PREPARATION_DEFINITION_VERSION,
        scope: { kind: LIVE2D_DOCUMENT_AGENT_SCOPE, id: document.id },
        context: {
          projectVersionId: document.live2dProjectVersionId,
          documentId: document.id,
          documentKind: 'preparation',
          boardPromptHash: input.boardPromptHash,
          generationSeq,
          ...(selection === null
            ? {}
            : {
                imageProviderConnectionId: selection.providerConnectionId,
                imageModelId: selection.modelId,
                imageSize
              })
        },
        provider: null,
        idempotencyKey: `live2d.boardGenerate:${hashCanonical({
          documentId: document.id,
          boardPromptHash: input.boardPromptHash,
          generationSeq,
          imageProviderConnectionId: selection?.providerConnectionId ?? null,
          imageModelId: selection?.modelId ?? null,
          imageSize,
          idempotencyKey
        }).slice(0, 64)}`
      })
    } catch (error) {
      if (
        error !== null &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'IDEMPOTENCY_KEY_REUSED'
      ) {
        throw new AppError('IDEMPOTENCY_KEY_REUSED', { scope: 'live2dBoardGeneration' })
      }
      throw error
    }
    void this.finalize(run.id, {
      documentId: document.id,
      boardPromptHash: input.boardPromptHash,
      generationSeq,
      ids
    }).catch((error: unknown) => {
      console.error('live2d board generation finalize failed', {
        runId: run.id,
        code: error instanceof Error ? error.name : 'UNKNOWN',
        detail: error instanceof Error ? error.message.slice(0, 200) : 'unknown'
      })
    })
    return { agentRunId: run.id }
  }

  private requirePreparationDocument(documentId: string): Live2DDocumentDto {
    const document = this.deps.documents.get(documentId)
    if (document.kind !== 'preparation') {
      throw new AppError('REQUEST_INVALID', { reason: 'board generation requires a preparation document' })
    }
    this.deps.projects.getVersion(document.live2dProjectVersionId)
    return document
  }

  private nextGenerationSeq(document: Live2DDocumentDto): number {
    const current = document.state.boardGenerationCount
    return typeof current === 'number' && Number.isSafeInteger(current) && current > 0 ? current + 1 : 1
  }

  private async finalize(
    runId: string,
    expected: {
      documentId: string
      boardPromptHash: string
      generationSeq: number
      ids: RequestIds
    }
  ): Promise<void> {
    const waited = await watchAgentRunUntilTerminal({
      runId,
      getRun: (id) => this.deps.agent.getRun(id)
    })
    if (waited.kind !== 'terminal') return
    const run = waited.run
    if (run.status !== 'completed' || run.output?.kind !== 'proposal') return
    if (run.output.proposalSchema !== LIVE2D_BOARD_GENERATION_SCHEMA) return
    const output = live2dBoardGenerationSchema.parse(run.output.payload)
    if (output.promptHash !== expected.boardPromptHash || output.generationSeq !== expected.generationSeq) {
      return
    }
    const document = this.deps.documents.get(expected.documentId)
    if (document.contentHash !== run.baseHashes.live2dDocument) {
      return
    }
    const currentArt = stringOf(document.state.boardArtAssetId)
    const previousReferences = boardReferenceAssetsSchema.safeParse(document.state.boardReferenceAssets)
    const previousReferenceIds = previousReferences.success
      ? previousReferences.data.map((reference) => reference.assetId)
      : []
    const references = output.boardReferenceAssets ?? []
    await this.deps.editRuns.recordCandidate({
      agentRunId: run.id,
      documentId: document.id,
      definitionId: LIVE2D_BOARD_GENERATE_AGENT_ID,
      definitionVersion: LIVE2D_PREPARATION_DEFINITION_VERSION,
      baseRowVersion: document.rowVersion,
      baseContentHash: document.contentHash,
      intent: `生成角色板第 ${output.generationSeq} 次`,
      operationSource: 'ai',
      proposalSchema: LIVE2D_BOARD_GENERATION_SCHEMA,
      proposalHash: hashCanonical(output),
      context: {
        generationSeq: output.generationSeq,
        boardPromptHash: output.promptHash,
        providerVersion: output.providerVersion
      },
      candidateState: {
        ...document.state,
        boardArtAssetId: output.assetId,
        ...(output.boardReferenceAssets === undefined
          ? {}
          : { boardReferenceAssets: output.boardReferenceAssets }),
        boardPromptHashAtGeneration: output.promptHash,
        boardGenerationCount: output.generationSeq,
        ready: true
      },
      beforeAssetIds: [
        ...(currentArt === null ? [] : [currentArt]),
        ...previousReferenceIds.filter((assetId) => assetId !== currentArt)
      ],
      afterAssetIds: [
        output.assetId,
        ...references.map((reference) => reference.assetId).filter((assetId) => assetId !== output.assetId)
      ],
      evidence: {
        promptHash: output.promptHash,
        generationSeq: output.generationSeq,
        width: output.width,
        height: output.height,
        referenceAssetCount: references.length,
        providerVersion: output.providerVersion
      },
      ids: expected.ids
    })
  }
}

const BODY_RANGE_TEXT = {
  full_body: '全身',
  half_body: '半身',
  bust: '胸像'
} as const

const MOUTH_SHAPE_TEXT = {
  none: '无口型变化需求',
  basic: '基础口型（闭口、半开、张开）',
  full: '完整口型（闭口、微张、半开、大张等）'
} as const

const MOTION_RANGE_TEXT = {
  low: '低幅度动作',
  medium: '中等幅度动作',
  high: '较大幅度动作'
} as const

const BOARD_NEGATIVE_TERMS = ['多角色', '多视图', '多格拼版', '文字', '水印', '复杂背景', '裁切肢体'] as const

/**
 * 目标约束由准备文档生成，和固定构图要求一起组成最终生图提示词；
 * 表情与口型只描述同一主视图里的部件语义，不要求多张参考图。
 */
export function boardGenerationConstraints(state: Record<string, unknown>): string[] {
  const parsed = targetRequirementsSchema.safeParse(state.target)
  if (!parsed.success) {
    return ['取景：目标未设置，按来源立绘可见身体范围取景，不补造缺失肢体。']
  }
  const target = parsed.data
  const lines = [
    `取景与身体范围：${BODY_RANGE_TEXT[target.bodyRange]}；${
      target.requireHands ? '双手完整可见' : '不强制露出双手'
    }；${target.requireFeet ? '双脚完整可见' : '不强制露出双脚'}。`,
    `表情语义（同一主视图的面部部件变化）：${
      target.expressions.length > 0 ? target.expressions.join('、') : '保持来源立绘的中性表情'
    }；不要拆成多张参考图。`,
    `口型语义（同一主视图的嘴部部件开合）：${MOUTH_SHAPE_TEXT[target.mouthShapes]}；不要拆成多张参考图。`,
    `动作范围：${MOTION_RANGE_TEXT[target.motionRange]}，四肢与躯干边界清晰。`,
    `背景：${
      target.background === 'transparent'
        ? '透明背景，无场景、道具与投影'
        : '纯色背景，颜色与人物可分离，无场景与道具'
    }。`
  ]
  const notes = target.notes?.trim()
  if (notes !== undefined && notes.length > 0) lines.push(`目标备注：${notes}`)
  return lines
}

export function boardGenerationPrompt(prompt: string, state: Record<string, unknown>): string {
  return [
    prompt,
    ...boardGenerationConstraints(state),
    '输出单张单角色正面主视图，角色完整不出画，不裁切身体与服饰。'
  ].join('\n')
}

function boardReferencePrompt(instruction: string): string {
  return [
    '根据参考立绘生成一张角色参考图，保持同一角色的身份、发型、服装、配色与画风一致。',
    instruction,
    '不要添加文字、水印、签名或无关场景。'
  ].join('\n')
}

/**
 * 分节提示词缺少参考图提示时按用途补齐：表情、配色、视角、局部细节与遮挡关系；
 * 目标要求了具体表情时逐项生成，未要求时生成一张通用表情参考。
 */
export function defaultBoardReferencePrompts(state: Record<string, unknown>): BoardReferencePrompt[] {
  const target = targetRequirementsSchema.safeParse(state.target)
  const expressions = target.success
    ? [...new Set(target.data.expressions.map((item) => item.trim()).filter((item) => item.length > 0))]
    : []
  const expressionPrompts: BoardReferencePrompt[] =
    expressions.length > 0
      ? expressions.map((expression) => ({
          role: 'expression',
          label: `表情参考 · ${expression}`,
          expressionKey: expression,
          prompt: boardReferencePrompt(
            `本图是参考图：忽略角色设定中只保留单一基础表情的限制；保持正面构图、服装、发型、姿势与画风不变，只将该角色的表情调整为「${expression}」，清晰呈现该表情的面部变化。`
          )
        }))
      : [
          {
            role: 'expression',
            label: '表情参考',
            prompt: boardReferencePrompt(
              '本图是参考图：忽略角色设定中只保留单一基础表情的限制；保持正面构图、服装、发型与画风不变，展示该角色闭眼、张嘴、微笑等表情变化，便于 Live2D 表情分层参考。'
            )
          }
        ]
  return [
    ...expressionPrompts,
    {
      role: 'palette',
      label: '配色参考',
      prompt: boardReferencePrompt(
        '本图是参考图：绘制该角色的配色参考板，清楚展示头发、皮肤、眼睛、服装主色与辅色、配饰等色块与色板；保持角色设定中的配色，不创造新服装或新角色。'
      )
    },
    {
      role: 'view',
      label: '视角参考',
      prompt: boardReferencePrompt(
        '本图是参考图：忽略角色设定中关于单张主视图或禁止多视角的限制；绘制该角色四分之三侧面视角的同一角色，保持身份、发型、服装、配色与比例一致，仅作为侧面结构参考。'
      )
    },
    {
      role: 'detail',
      label: '局部细节参考',
      prompt: boardReferencePrompt(
        '本图是参考图：放大展示该角色面部五官、发丝、手部与标志性配饰的局部细节，保持身份、配色与画风一致。'
      )
    },
    {
      role: 'occlusion',
      label: '遮挡参考',
      prompt: boardReferencePrompt(
        '本图是参考图：展示该角色后发、衣摆内侧、被手臂或衣物遮挡部分以及前后层关系，便于 Live2D 补层与分层参考。'
      )
    }
  ]
}

export interface BoardGenerateCallbackDeps {
  documents: Pick<Live2DDocumentService, 'listVersionDocuments'>
  assets: Pick<AssetService, 'openContent' | 'ingestGenerated'>
  connections: Pick<ProviderConnectionService, 'list' | 'resolveModel'>
  registry: Pick<ProviderRegistry, 'image'>
  sourceArtworkAssetId(projectVersionId: string): string
}

/** 工具层只暴露稳定错误码，Provider 的 HTTP 状态和上游 code 随诊断信息保留。 */
function boardToolError(error: unknown): unknown {
  if (error instanceof AgentRuntimeError) return error
  if (error instanceof ProviderError) {
    return new AgentRuntimeError(error.code, {
      providerStatus: error.providerStatus,
      providerCode: error.providerCode
    })
  }
  if (error instanceof AppError) return new AgentRuntimeError(error.code, error.details)
  return error
}

interface BoardImageGenerationContext {
  provider: ImageProvider
  assets: BoardGenerateCallbackDeps['assets']
  image: NonNullable<ProviderModelSelection['capabilities']['image']>
  source: ReturnType<AssetService['openContent']>
  size: string
  negativePrompt: string
  runId: string
  signal: AbortSignal
}

async function generateBoardImage(
  context: BoardImageGenerationContext,
  basePrompt: string
): Promise<{ assetId: string; width: number; height: number; providerVersion: string }> {
  if (context.signal.aborted) throw new Error('aborted')
  const requestPrompt = context.image.supportsNegativePrompt
    ? basePrompt
    : `${basePrompt}\n避免出现：${context.negativePrompt}。`
  const result = await generateValidatedImages({
    provider: context.provider,
    request: {
      prompt: requestPrompt,
      ...(context.image.supportsNegativePrompt ? { negativePrompt: context.negativePrompt } : {}),
      referenceImages: [
        {
          mimeType: context.source.asset.mediaType,
          data: context.source.bytes,
          role: 'identity_reference'
        }
      ],
      count: 1,
      size: context.size
    },
    context: { requestId: context.runId, signal: context.signal }
  })
  const generated = result.images[0]
  if (generated === undefined) {
    throw new AppError('LIVE2D_AUDIT_INVALID_OUTPUT', {
      reason: 'image provider returned no image'
    })
  }
  const ingested = await context.assets.ingestGenerated({
    bytes: generated.data,
    mimeType: generated.mimeType,
    sourceRef: boardGenerationSourceRef(context.runId),
    modelRef: result.model
  })
  return {
    assetId: ingested.asset.id,
    width: ingested.asset.width ?? generated.width,
    height: ingested.asset.height ?? generated.height,
    providerVersion: result.model
  }
}

/** 分节提示词决定每张参考图的独立提示词；缺少的参考角色回退到默认提示词。 */
function boardPromptParts(
  prompt: string,
  state: Record<string, unknown>
): { mainPrompt: string; references: BoardReferencePrompt[] } {
  const sections = parseBoardPromptSections(prompt)
  const suppliedRoles = new Set(sections.references.map((reference) => reference.role))
  return {
    mainPrompt: sections.mainPrompt ?? prompt,
    references: [
      ...sections.references,
      ...defaultBoardReferencePrompts(state).filter((reference) => !suppliedRoles.has(reference.role))
    ]
  }
}

/** 生图回调是唯一接触图片 Provider 的位置，正文只从当前准备文档读取。 */
interface BoardGenerateValue {
  projectVersionId: string
  boardPromptHash: string
  generationSeq: number
  providerConnectionId?: string | undefined
  modelId?: string | undefined
  imageSize?: string | undefined
}

async function prepareBoardGeneration(
  input: BoardGenerateCallbackDeps,
  value: BoardGenerateValue,
  context: { runId: string; signal: AbortSignal }
): Promise<{
  prompt: string
  promptHash: string
  state: Record<string, unknown>
  imageContext: BoardImageGenerationContext
}> {
  const document = input.documents
    .listVersionDocuments(value.projectVersionId)
    .find((candidate) => candidate.kind === 'preparation')
  if (document === undefined) {
    throw new AppError('RESOURCE_NOT_FOUND', { resource: 'live2dPreparationDocument' })
  }
  const prompt = stringOf(document.state.boardPrompt)
  const promptHash = stringOf(document.state.boardPromptHash)
  if (
    prompt === null ||
    promptHash !== value.boardPromptHash ||
    live2dBoardPromptHash(prompt) !== promptHash
  ) {
    throw new AppError('REQUEST_INVALID', { reason: 'boardPromptHash is stale' })
  }
  const selection =
    value.providerConnectionId !== undefined && value.modelId !== undefined
      ? input.connections.resolveModel(value.providerConnectionId, 'image', value.modelId)
      : requireImageSelection(input.connections)
  const image = selection.capabilities.image
  if (!image) throw new AppError('PROVIDER_CAPABILITY_UNSUPPORTED', { capability: 'image' })
  const target = targetRequirementsSchema.safeParse(document.state.target)
  const bodyRange = target.success && target.data.bodyRange === 'full_body' ? 'full_body' : 'other'
  const size = value.imageSize ?? portraitImageSize(selection, bodyRange)
  if (!image.sizes.includes(size)) {
    throw new AppError('REQUEST_INVALID', {
      reason: `image size ${size} is not supported by the selected model`
    })
  }
  const provider: ImageProvider = await input.registry.image(selection.providerConnectionId, selection)
  const source = input.assets.openContent(
    boardSourceAssetId(document.state, input.sourceArtworkAssetId(value.projectVersionId))
  )
  return {
    prompt,
    promptHash,
    state: document.state,
    imageContext: {
      provider,
      assets: input.assets,
      image,
      source,
      size,
      negativePrompt: BOARD_NEGATIVE_TERMS.join('、'),
      runId: context.runId,
      signal: context.signal
    }
  }
}

export function createBoardGenerateCallback(input: BoardGenerateCallbackDeps) {
  return async (
    value: BoardGenerateValue,
    context: { runId: string; signal: AbortSignal }
  ): Promise<Live2DBoardGeneration> => {
    try {
      if (context.signal.aborted) throw new Error('aborted')
      const prepared = await prepareBoardGeneration(input, value, context)
      const parts = boardPromptParts(prepared.prompt, prepared.state)
      const main = await generateBoardImage(
        prepared.imageContext,
        boardGenerationPrompt(parts.mainPrompt, prepared.state)
      )
      const boardReferenceAssets: BoardReferenceAsset[] = []
      for (const reference of parts.references) {
        const generated = await generateBoardImage(prepared.imageContext, reference.prompt)
        boardReferenceAssets.push({
          assetId: generated.assetId,
          role: reference.role,
          label: reference.label,
          ...(reference.expressionKey === undefined ? {} : { expressionKey: reference.expressionKey })
        })
      }
      return {
        schemaVersion: LIVE2D_BOARD_GENERATION_SCHEMA,
        assetId: main.assetId,
        width: main.width,
        height: main.height,
        boardReferenceAssets,
        promptHash: prepared.promptHash,
        generationSeq: value.generationSeq,
        providerVersion: main.providerVersion
      }
    } catch (error) {
      throw boardToolError(error)
    }
  }
}
