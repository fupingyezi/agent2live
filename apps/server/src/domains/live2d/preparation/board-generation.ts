import type Database from 'better-sqlite3'
import {
  LIVE2D_BOARD_GENERATION_SCHEMA,
  hashCanonical,
  live2dBoardGenerationSchema,
  targetRequirementsSchema,
  type Live2DBoardGeneration,
  type Live2DDocumentDto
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
import { watchAgentRunUntilTerminal } from '../../../application/agent/watch'
import { generateValidatedImages } from '../../../application/agent/image-provider'

const FINALIZE_GRACE_MS = 30_000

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

/** 每个运行只产出一张角色板候选，图片接受后才替换当前主图。 */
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
      maxWallTimeMs: 900_000,
      graceMs: FINALIZE_GRACE_MS,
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
        boardPromptHashAtGeneration: output.promptHash,
        boardGenerationCount: output.generationSeq,
        ready: true
      },
      beforeAssetIds: currentArt === null ? [] : [currentArt],
      afterAssetIds: [output.assetId],
      evidence: {
        promptHash: output.promptHash,
        generationSeq: output.generationSeq,
        width: output.width,
        height: output.height,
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
    '输出单张单角色正面主视图，角色完整不出血，不裁切身体与服饰。'
  ].join('\n')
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

/** 生图回调是唯一接触图片 Provider 的位置，正文只从当前准备文档读取。 */
export function createBoardGenerateCallback(input: BoardGenerateCallbackDeps) {
  return async (
    value: {
      projectVersionId: string
      boardPromptHash: string
      generationSeq: number
      providerConnectionId?: string | undefined
      modelId?: string | undefined
      imageSize?: string | undefined
    },
    context: { runId: string; signal: AbortSignal }
  ): Promise<Live2DBoardGeneration> => {
    try {
      if (context.signal.aborted) throw new Error('aborted')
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
      const basePrompt = boardGenerationPrompt(prompt, document.state)
      const negativePrompt = BOARD_NEGATIVE_TERMS.join('、')
      const requestPrompt = image.supportsNegativePrompt
        ? basePrompt
        : `${basePrompt}\n避免出现：${negativePrompt}。`
      const result = await generateValidatedImages({
        provider,
        request: {
          prompt: requestPrompt,
          ...(image.supportsNegativePrompt ? { negativePrompt } : {}),
          referenceImages: [
            {
              mimeType: source.asset.mediaType,
              data: source.bytes,
              role: 'identity_reference'
            }
          ],
          count: 1,
          size
        },
        context: { requestId: context.runId, signal: context.signal }
      })
      const generated = result.images[0]
      if (generated === undefined) {
        throw new AppError('LIVE2D_AUDIT_INVALID_OUTPUT', {
          reason: 'image provider returned no image'
        })
      }
      const ingested = await input.assets.ingestGenerated({
        bytes: generated.data,
        mimeType: generated.mimeType,
        sourceRef: boardGenerationSourceRef(context.runId),
        modelRef: result.model
      })
      return {
        schemaVersion: LIVE2D_BOARD_GENERATION_SCHEMA,
        assetId: ingested.asset.id,
        width: ingested.asset.width ?? generated.width,
        height: ingested.asset.height ?? generated.height,
        promptHash,
        generationSeq: value.generationSeq,
        providerVersion: result.model
      }
    } catch (error) {
      throw boardToolError(error)
    }
  }
}
