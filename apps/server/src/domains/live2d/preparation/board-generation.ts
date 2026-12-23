import type Database from 'better-sqlite3'
import {
  BOARD_EXPRESSION_META_VERSION,
  LIVE2D_BOARD_GENERATION_SCHEMA,
  boardExpressionFailuresSchema,
  boardReferenceAssetsSchema,
  buildBoardReferencePlan,
  hashCanonical,
  isKnownFacialActionKey,
  live2dBoardGenerationSchema,
  normalizeFacialActionName,
  targetRequirementsSchema,
  type BoardExpressionFailure,
  type BoardExpressionRetryAction,
  type BoardReferenceAsset,
  type Live2DBoardGeneration,
  type Live2DDocumentDto,
  type ProviderModelSelection,
  type TargetRequirements
} from '@agent2live/contracts'
import { AgentRuntimeError, type AgentHarness, type AgentRunRecord } from '@agent2live/agent-runtime'
import { ProviderError, type ImageProvider } from '@agent2live/providers'
import { sha256Hex } from '@agent2live/contracts'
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
import {
  parseBoardPromptSections,
  type BoardExpressionActionPlanItem,
  type BoardOtherReferenceRole,
  type BoardReferencePrompt
} from '@agent2live/contracts'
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

function referencedAssetIdsOf(reference: BoardReferenceAsset): string[] {
  const ids = [reference.assetId]
  const meta = reference.expressionMeta
  if (meta !== undefined) {
    if (meta.maskAssetId !== null) ids.push(meta.maskAssetId)
    ids.push(...meta.partAssetIds)
  }
  return ids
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
  expressionRetry?: { mainHash: string; actions: BoardExpressionRetryAction[] } | undefined
}

export interface BoardGenerationServiceDeps {
  db: Database.Database
  clock: Clock
  projects: Live2DProjectService
  documents: Live2DDocumentService
  editRuns: Pick<Live2DEditRunService, 'recordCandidate'>
  connections: Pick<ProviderConnectionService, 'list' | 'resolveModel'>
  agent: Pick<AgentHarness, 'createRun' | 'getRun'>
  /** 脸部表情主图驱动流程开关；关闭时拒绝单项重试入口。 */
  facialBoardEnabled?: boolean | undefined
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
    const retry = input.expressionRetry ?? null
    if (retry !== null && this.deps.facialBoardEnabled === false) {
      throw new AppError('REQUEST_INVALID', { reason: 'expression retry is disabled' })
    }
    let retryContext: {
      retryMainAssetId: string
      retryMainHash: string
      retryActions: BoardExpressionRetryAction[]
    } | null = null
    if (retry !== null) {
      const mainAssetId = stringOf(document.state.boardArtAssetId)
      const mainContentHash = stringOf(document.state.boardArtContentHash)
      if (mainAssetId === null) {
        throw new AppError('REQUEST_INVALID', {
          reason: 'expression retry requires an accepted board main view'
        })
      }
      if (mainContentHash === null || mainContentHash !== retry.mainHash) {
        throw new AppError('REQUEST_INVALID', {
          reason: 'expression retry main hash does not match the current board main view'
        })
      }
      retryContext = {
        retryMainAssetId: mainAssetId,
        retryMainHash: mainContentHash,
        retryActions: retry.actions
      }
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
          ...(retryContext === null ? {} : retryContext),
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
          retryMainHash: retry?.mainHash ?? null,
          retryActions: retry?.actions.map((action) => action.actionKey) ?? null,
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
      ids,
      ...(retryContext === null ? {} : { retry: retryContext })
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
      retry?: {
        retryMainAssetId: string
        retryMainHash: string
        retryActions: BoardExpressionRetryAction[]
      }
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
    const previousReferenceList = previousReferences.success ? previousReferences.data : []
    const previousFailures = boardExpressionFailuresSchema.safeParse(document.state.boardExpressionFailures)
    const previousFailureList = previousFailures.success ? previousFailures.data : []
    const retry = expected.retry ?? null
    if (retry !== null) {
      // 主图已更换或哈希变化时拒绝把旧重试结果写回。
      const currentMainHash = stringOf(document.state.boardArtContentHash)
      if (
        currentArt !== retry.retryMainAssetId ||
        currentMainHash === null ||
        currentMainHash !== retry.retryMainHash
      ) {
        return
      }
    }
    const retryKeys = retry === null ? null : new Set(retry.retryActions.map((action) => action.actionKey))
    const actionKeyOfReference = (reference: BoardReferenceAsset): string | null => {
      if (reference.role !== 'expression') return null
      if (reference.expressionMeta !== undefined) return reference.expressionMeta.actionKey
      if (reference.expressionKey !== undefined) {
        const normalized = normalizeFacialActionName(reference.expressionKey)
        if (normalized !== null) return normalized.actionKey
      }
      return reference.expressionKey ?? null
    }
    const references =
      retryKeys === null
        ? (output.boardReferenceAssets ?? [])
        : [
            ...previousReferenceList.filter((reference) => {
              const key = actionKeyOfReference(reference)
              return key === null || !retryKeys.has(key)
            }),
            ...(output.boardReferenceAssets ?? [])
          ]
    const failures =
      retryKeys === null
        ? (output.expressionFailures ?? [])
        : [
            ...previousFailureList.filter((failure) => !retryKeys.has(failure.actionKey)),
            ...(output.expressionFailures ?? [])
          ]
    const referencedAssetIds: string[] = []
    for (const reference of references) {
      referencedAssetIds.push(reference.assetId)
      const meta = reference.expressionMeta
      if (meta === undefined) continue
      if (meta.maskAssetId !== null) referencedAssetIds.push(meta.maskAssetId)
      referencedAssetIds.push(...meta.partAssetIds)
    }
    const nextArtAssetId = retry === null ? output.assetId : retry.retryMainAssetId
    const nextArtContentHash =
      retry === null
        ? (output.mainContentHash ?? stringOf(document.state.boardArtContentHash))
        : retry.retryMainHash
    const candidateState: Record<string, unknown> = {
      ...document.state,
      boardArtAssetId: nextArtAssetId,
      ...(nextArtContentHash === null ? {} : { boardArtContentHash: nextArtContentHash }),
      ...(retry === null || output.boardReferenceAssets !== undefined
        ? { boardReferenceAssets: references }
        : {}),
      boardExpressionFailures: failures.length === 0 ? undefined : failures,
      boardPromptHashAtGeneration: output.promptHash,
      boardGenerationCount: output.generationSeq,
      ready: true
    }
    await this.deps.editRuns.recordCandidate({
      agentRunId: run.id,
      documentId: document.id,
      definitionId: LIVE2D_BOARD_GENERATE_AGENT_ID,
      definitionVersion: LIVE2D_PREPARATION_DEFINITION_VERSION,
      baseRowVersion: document.rowVersion,
      baseContentHash: document.contentHash,
      intent: retry === null ? `生成角色板第 ${output.generationSeq} 次` : '重试未完成的脸部表情',
      operationSource: 'ai',
      proposalSchema: LIVE2D_BOARD_GENERATION_SCHEMA,
      proposalHash: hashCanonical(output),
      context: {
        generationSeq: output.generationSeq,
        boardPromptHash: output.promptHash,
        providerVersion: output.providerVersion,
        ...(retry === null
          ? {}
          : {
              retryMainHash: retry.retryMainHash,
              retryActionKeys: retry.retryActions.map((action) => action.actionKey)
            })
      },
      candidateState,
      beforeAssetIds: [
        ...(currentArt === null ? [] : [currentArt]),
        ...previousReferenceList
          .flatMap((reference) => referencedAssetIdsOf(reference))
          .filter((assetId) => assetId !== currentArt)
      ],
      afterAssetIds: [nextArtAssetId, ...referencedAssetIds.filter((assetId) => assetId !== nextArtAssetId)],
      evidence: {
        promptHash: output.promptHash,
        generationSeq: output.generationSeq,
        width: output.width,
        height: output.height,
        referenceAssetCount: references.length,
        providerVersion: output.providerVersion,
        ...(nextArtContentHash === null ? {} : { mainContentHash: nextArtContentHash }),
        ...(failures.length === 0 ? {} : { expressionFailures: failures }),
        ...(retry === null ? {} : { retryActionKeys: retry.retryActions.map((action) => action.actionKey) })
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
export function boardGenerationConstraints(state: Record<string, unknown>, legacy = false): string[] {
  const parsed = targetRequirementsSchema.safeParse(state.target)
  if (!parsed.success) {
    return ['取景：目标未设置，按来源立绘可见身体范围取景，不补造缺失肢体。']
  }
  const target = parsed.data
  const lines = [
    `取景与身体范围：${BODY_RANGE_TEXT[target.bodyRange]}；${
      target.requireHands ? '双手完整可见' : '不强制露出双手'
    }；${target.requireFeet ? '双脚完整可见' : '不强制露出双脚'}。`,
    legacy
      ? `表情语义（同一主视图的面部部件变化）：${
          target.expressions.length > 0 ? target.expressions.join('、') : '保持来源立绘的中性表情'
        }；不要拆成多张参考图。`
      : `表情语义：主视图保持中性基础表情；表情差异（${
          target.expressions.length > 0 ? target.expressions.join('、') : '默认闭眼与张嘴'
        }）分别作为独立表情参考图生成，不画进主视图。`,
    legacy
      ? `口型语义（同一主视图的嘴部部件开合）：${MOUTH_SHAPE_TEXT[target.mouthShapes]}；不要拆成多张参考图。`
      : `口型语义（每个口型动作单独生成参考图）：${MOUTH_SHAPE_TEXT[target.mouthShapes]}。`,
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

export function boardGenerationPrompt(
  prompt: string,
  state: Record<string, unknown>,
  legacy = false
): string {
  return [
    prompt,
    ...boardGenerationConstraints(state, legacy),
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

function targetOf(state: Record<string, unknown>): TargetRequirements | null {
  const parsed = targetRequirementsSchema.safeParse(state.target)
  return parsed.success ? parsed.data : null
}

const EXPRESSION_BASE_INSTRUCTIONS: Record<string, string> = {
  'eyes.closed':
    '以提供的正面主图为底，双眼自然完全闭合，保留原睫毛风格与眼角位置。眉毛、嘴、头部角度、脸型、头发、眼镜、服装、画布及构图保持不变。只输出一个姿态。',
  'mouth.open':
    '以提供的正面主图为底，嘴巴自然张开，能看见口腔，保留原唇形风格与位置。眼睛、眉毛、头部角度、脸型、头发、眼镜、服装、画布及构图保持不变。只输出一个姿态。',
  'eyes.open':
    '以提供的正面主图为底，双眼自然睁开，保留原睫毛与眼部风格及眼角位置。眉毛、嘴、头部角度、脸型、头发、眼镜、服装、画布及构图保持不变。只输出一个姿态。',
  'mouth.closed':
    '以提供的正面主图为底，嘴巴自然闭合，保留原唇形风格与位置。眼睛、眉毛、头部角度、脸型、头发、眼镜、服装、画布及构图保持不变。只输出一个姿态。',
  'mouth.smile':
    '以提供的正面主图为底，嘴角自然上扬微笑，保留原唇形风格与位置。眼睛、眉毛、头部角度、脸型、头发、眼镜、服装、画布及构图保持不变。只输出一个姿态。',
  'eyes.left.closed':
    '以提供的正面主图为底，仅闭合左眼，保留原睫毛风格与眼角位置。右眼、眉毛、嘴、头部角度、脸型、头发、眼镜、服装、画布及构图保持不变。只输出一个姿态。',
  'eyes.right.closed':
    '以提供的正面主图为底，仅闭合右眼，保留原睫毛风格与眼角位置。左眼、眉毛、嘴、头部角度、脸型、头发、眼镜、服装、画布及构图保持不变。只输出一个姿态。'
}

/** 单个表情参考图的提示词：先锁定主图与单动作，再补充该动作的局部要求与通用风格。 */
export function facialExpressionReferencePrompt(
  action: BoardExpressionActionPlanItem,
  genericStyleHint: string | null
): string {
  const base =
    EXPRESSION_BASE_INSTRUCTIONS[action.actionKey] ??
    `以提供的正面主图为底，只将表情调整为「${action.label}」，其余面部、发型、服装、画布与构图保持不变。只输出一个姿态。`
  const lines = [base, '保持与主图相同的画布尺寸、人物位置、比例与构图，不要裁切、缩放或移动人物。']
  if (action.sectionPrompt !== null && action.sectionPrompt.trim().length > 0) {
    lines.push(`本动作补充要求：${action.sectionPrompt.trim()}`)
  }
  if (genericStyleHint !== null && genericStyleHint.trim().length > 0) {
    lines.push(`通用风格提示：${genericStyleHint.trim()}`)
  }
  lines.push('不要添加文字、水印、签名或多姿态拼版。')
  return lines.join('\n')
}

const DEFAULT_OTHER_REFERENCES: readonly BoardReferencePrompt[] = [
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

export interface BoardPromptParts {
  mainPrompt: string
  expressionReferences: Array<{ actionKey: string; label: string; prompt: string }>
  otherReferences: BoardReferencePrompt[]
}

/** 按动作键合并表情分节与默认动作；其他参考按用途保留，缺少的用途回退默认提示。 */
export function boardPromptParts(prompt: string, state: Record<string, unknown>): BoardPromptParts {
  const plan = buildBoardReferencePlan(prompt, targetOf(state))
  const expressionReferences = plan.expressionActions.map((action) => ({
    actionKey: action.actionKey,
    label: action.label,
    prompt: facialExpressionReferencePrompt(action, plan.genericStyleHint)
  }))
  const suppliedOther = new Set(plan.otherSections.map((section) => section.role))
  const otherReferences: BoardReferencePrompt[] = [
    ...plan.otherSections.map((section) => ({
      role: section.role,
      label: section.label,
      prompt: section.prompt
    })),
    ...DEFAULT_OTHER_REFERENCES.filter(
      (reference) => !suppliedOther.has(reference.role as BoardOtherReferenceRole)
    )
  ]
  return {
    mainPrompt: plan.mainPrompt ?? prompt,
    expressionReferences,
    otherReferences
  }
}

/** 目标要求了具体表情时逐项生成独立参考图，未要求时默认生成闭眼与张嘴两个动作。 */
export function defaultBoardReferencePrompts(state: Record<string, unknown>): BoardReferencePrompt[] {
  const parts = boardPromptParts('', state)
  return [
    ...parts.expressionReferences.map((action) => ({
      role: 'expression' as const,
      label: `表情参考 · ${action.label}`,
      expressionKey: action.actionKey,
      prompt: action.prompt
    })),
    ...parts.otherReferences
  ]
}

export interface BoardGenerateCallbackDeps {
  documents: Pick<Live2DDocumentService, 'listVersionDocuments'>
  assets: Pick<AssetService, 'openContent' | 'ingestGenerated'>
  connections: Pick<ProviderConnectionService, 'list' | 'resolveModel'>
  registry: Pick<ProviderRegistry, 'image'>
  sourceArtworkAssetId(projectVersionId: string): string
  /** 为 false 时回退到以前由来源立绘驱动的角色板生成流程。 */
  facialBoardEnabled?: boolean | undefined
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

interface BoardImageReference {
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp'
  data: Buffer
}

interface GeneratedBoardImage {
  assetId: string
  width: number
  height: number
  providerVersion: string
  sha256: string
  bytes: Buffer
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp'
}

function referenceMimeTypeOf(mediaType: string): 'image/png' | 'image/jpeg' | 'image/webp' {
  return mediaType === 'image/jpeg' || mediaType === 'image/webp' ? mediaType : 'image/png'
}

async function generateBoardImage(
  context: BoardImageGenerationContext,
  basePrompt: string,
  reference: BoardImageReference
): Promise<GeneratedBoardImage> {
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
          mimeType: reference.mimeType,
          data: reference.data,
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
  const ingestedAsset = ingested.asset as {
    id: string
    width?: number | null
    height?: number | null
    sha256?: string
  }
  return {
    assetId: ingestedAsset.id,
    width: ingestedAsset.width ?? generated.width,
    height: ingestedAsset.height ?? generated.height,
    providerVersion: result.model,
    sha256: typeof ingestedAsset.sha256 === 'string' ? ingestedAsset.sha256 : generated.sha256,
    bytes: generated.data,
    mimeType: generated.mimeType
  }
}

function isGlobalBoardGenerationError(error: unknown): boolean {
  if (!(error instanceof ProviderError)) return false
  return error.code === 'PROVIDER_AUTH_FAILED' || error.code === 'PROVIDER_CANCELLED'
}

function expressionGenerationFailureReason(error: unknown): string {
  if (error instanceof ProviderError) {
    if (error.code === 'PROVIDER_RATE_LIMITED') return '提供方限流，稍后可重试'
    if (error.code === 'PROVIDER_TIMEOUT') return '生成超时，稍后可重试'
    if (error.code === 'PROVIDER_CONTENT_FILTERED' || error.code === 'PROVIDER_CONTENT_REJECTED') {
      return '内容被提供方拒绝'
    }
    if (error.code === 'PROVIDER_INVALID_RESPONSE') return '提供方返回无效图片'
  }
  return '生成失败'
}

/** 生图回调是唯一接触图片 Provider 的位置，正文只从当前准备文档读取。 */
interface BoardGenerateValue {
  projectVersionId: string
  boardPromptHash: string
  generationSeq: number
  providerConnectionId?: string | undefined
  modelId?: string | undefined
  imageSize?: string | undefined
  retryMainAssetId?: string | undefined
  retryMainHash?: string | undefined
  retryActions?: BoardExpressionRetryAction[] | undefined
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

function legacyDefaultBoardReferencePrompts(state: Record<string, unknown>): BoardReferencePrompt[] {
  const target = targetRequirementsSchema.safeParse(state.target)
  const expressions = target.success
    ? [...new Set(target.data.expressions.map((item) => item.trim()).filter((item) => item.length > 0))]
    : []
  const expressionPrompts: BoardReferencePrompt[] =
    expressions.length > 0
      ? expressions.map((expression) => ({
          role: 'expression' as const,
          label: `表情参考 · ${expression}`,
          expressionKey: expression,
          prompt: boardReferencePrompt(
            `本图是参考图：忽略角色设定中只保留单一基础表情的限制；保持正面构图、服装、发型、姿势与画风不变，只将该角色的表情调整为「${expression}」，清晰呈现该表情的面部变化。`
          )
        }))
      : [
          {
            role: 'expression' as const,
            label: '表情参考',
            prompt: boardReferencePrompt(
              '本图是参考图：忽略角色设定中只保留单一基础表情的限制；保持正面构图、服装、发型与画风不变，展示该角色闭眼、张嘴、微笑等表情变化，便于 Live2D 表情分层参考。'
            )
          }
        ]
  return [...expressionPrompts, ...DEFAULT_OTHER_REFERENCES]
}

function legacyBoardPromptParts(
  prompt: string,
  state: Record<string, unknown>
): { mainPrompt: string; references: BoardReferencePrompt[] } {
  const sections = parseBoardPromptSectionsLegacy(prompt)
  const suppliedRoles = new Set(sections.references.map((reference) => reference.role))
  return {
    mainPrompt: sections.mainPrompt ?? prompt,
    references: [
      ...sections.references,
      ...legacyDefaultBoardReferencePrompts(state).filter((reference) => !suppliedRoles.has(reference.role))
    ]
  }
}

function parseBoardPromptSectionsLegacy(prompt: string) {
  const sections = parseBoardPromptSections(prompt)
  return sections
}

export function createBoardGenerateCallback(input: BoardGenerateCallbackDeps) {
  return async (
    value: BoardGenerateValue,
    context: { runId: string; signal: AbortSignal }
  ): Promise<Live2DBoardGeneration> => {
    try {
      if (context.signal.aborted) throw new Error('aborted')
      const prepared = await prepareBoardGeneration(input, value, context)
      const sourceReference: BoardImageReference = {
        mimeType: referenceMimeTypeOf(prepared.imageContext.source.asset.mediaType),
        data: prepared.imageContext.source.bytes
      }
      if (input.facialBoardEnabled === false) {
        const legacyParts = legacyBoardPromptParts(prepared.prompt, prepared.state)
        const legacyMain = await generateBoardImage(
          prepared.imageContext,
          boardGenerationPrompt(legacyParts.mainPrompt, prepared.state, true),
          sourceReference
        )
        const legacyReferences: BoardReferenceAsset[] = []
        for (const reference of legacyParts.references) {
          const generated = await generateBoardImage(prepared.imageContext, reference.prompt, sourceReference)
          legacyReferences.push({
            assetId: generated.assetId,
            role: reference.role,
            label: reference.label,
            ...(reference.expressionKey === undefined ? {} : { expressionKey: reference.expressionKey })
          })
        }
        return {
          schemaVersion: LIVE2D_BOARD_GENERATION_SCHEMA,
          assetId: legacyMain.assetId,
          width: legacyMain.width,
          height: legacyMain.height,
          boardReferenceAssets: legacyReferences,
          promptHash: prepared.promptHash,
          generationSeq: value.generationSeq,
          providerVersion: legacyMain.providerVersion
        }
      }
      const parts = boardPromptParts(prepared.prompt, prepared.state)
      const useRetry =
        value.retryMainAssetId !== undefined &&
        value.retryMainHash !== undefined &&
        value.retryActions !== undefined
      let main: GeneratedBoardImage
      if (useRetry) {
        const mainContent = prepared.imageContext.assets.openContent(value.retryMainAssetId!)
        const actualHash = sha256Hex(mainContent.bytes)
        if (actualHash !== value.retryMainHash) {
          throw new AppError('REQUEST_INVALID', {
            reason: 'retry main hash does not match the current board main view'
          })
        }
        const mainAsset = mainContent.asset as {
          width?: number | null
          height?: number | null
          mediaType: string
        }
        const width = mainAsset.width ?? 0
        const height = mainAsset.height ?? 0
        if (width <= 0 || height <= 0) {
          throw new AppError('LIVE2D_AUDIT_INVALID_OUTPUT', {
            reason: 'board main view has no dimensions'
          })
        }
        main = {
          assetId: value.retryMainAssetId!,
          width,
          height,
          providerVersion: 'board-retry',
          sha256: actualHash,
          bytes: mainContent.bytes,
          mimeType: referenceMimeTypeOf(mainAsset.mediaType)
        }
      } else {
        main = await generateBoardImage(
          prepared.imageContext,
          boardGenerationPrompt(parts.mainPrompt, prepared.state),
          sourceReference
        )
      }
      const plan = buildBoardReferencePlan(prepared.prompt, targetOf(prepared.state))
      const plannedPromptByKey = new Map(
        plan.expressionActions.map((action) => [
          action.actionKey,
          facialExpressionReferencePrompt(action, plan.genericStyleHint)
        ])
      )
      const expressionActions = useRetry
        ? value.retryActions!.map((action) => ({
            actionKey: action.actionKey,
            label: action.label,
            prompt:
              plannedPromptByKey.get(action.actionKey) ??
              facialExpressionReferencePrompt(
                {
                  actionKey: action.actionKey,
                  label: action.label,
                  sectionPrompt: null,
                  custom: !isKnownFacialActionKey(action.actionKey)
                },
                plan.genericStyleHint
              )
          }))
        : parts.expressionReferences
      const boardReferenceAssets: BoardReferenceAsset[] = []
      const expressionFailures: BoardExpressionFailure[] = []
      for (const action of expressionActions) {
        try {
          const generated = await generateBoardImage(prepared.imageContext, action.prompt, {
            mimeType: main.mimeType,
            data: main.bytes
          })
          boardReferenceAssets.push({
            assetId: generated.assetId,
            role: 'expression',
            label: `表情参考 · ${action.label}`,
            expressionKey: action.actionKey,
            expressionMeta: {
              version: BOARD_EXPRESSION_META_VERSION,
              actionKey: action.actionKey,
              mainAssetId: main.assetId,
              mainContentHash: main.sha256,
              canvas: { width: main.width, height: main.height },
              crop: null,
              transform: { scale: 1, offsetX: 0, offsetY: 0, rotationDeg: 0 },
              maskAssetId: null,
              partAssetIds: [],
              quality: { status: 'extractable', reason: '同画布生成，待透明提取与叠放校验' }
            }
          })
        } catch (error) {
          if (context.signal.aborted) throw error
          if (isGlobalBoardGenerationError(error)) throw error
          expressionFailures.push({
            actionKey: action.actionKey,
            label: action.label,
            reason: expressionGenerationFailureReason(error)
          })
        }
      }
      if (!useRetry) {
        for (const reference of parts.otherReferences) {
          const generated = await generateBoardImage(prepared.imageContext, reference.prompt, sourceReference)
          boardReferenceAssets.push({
            assetId: generated.assetId,
            role: reference.role,
            label: reference.label,
            ...(reference.expressionKey === undefined ? {} : { expressionKey: reference.expressionKey })
          })
        }
      }
      return {
        schemaVersion: LIVE2D_BOARD_GENERATION_SCHEMA,
        assetId: main.assetId,
        width: main.width,
        height: main.height,
        boardReferenceAssets,
        ...(expressionFailures.length === 0 ? {} : { expressionFailures }),
        mainContentHash: main.sha256,
        promptHash: prepared.promptHash,
        generationSeq: value.generationSeq,
        providerVersion: main.providerVersion
      }
    } catch (error) {
      throw boardToolError(error)
    }
  }
}
