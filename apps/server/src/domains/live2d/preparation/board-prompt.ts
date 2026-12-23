import type Database from 'better-sqlite3'
import {
  LIVE2D_BOARD_PROMPT_SCHEMA,
  hashCanonical,
  live2dBoardPromptSchema,
  type Live2DDocumentDto,
  type ProviderModelSelection
} from '@agent2live/contracts'
import type { AgentHarness, AgentRunRecord } from '@agent2live/agent-runtime'
import { LIVE2D_BOARD_PROMPT_AGENT_ID, LIVE2D_PREPARATION_DEFINITION_VERSION } from './agent-definitions'
import { LIVE2D_DOCUMENT_AGENT_SCOPE } from '../scope'
import { withoutLegacyLayerArtKey } from './layer-art'
import { AppError } from '../../../platform/errors'
import type { AssetService } from '../../../platform/services/assets'
import type { Clock } from '../../../platform/services/clock'
import type { ProviderConnectionService } from '../../provider'
import type { RequestIds } from '../../../platform/services/request-ids'
import type { Live2DDocumentService } from '../documents'
import type { Live2DEditRunService } from '../edit-runs'
import type { Live2DProjectService } from '../projects'
import { watchAgentRunUntilTerminal } from '../../../application/agent/watch'

function stringOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function fullPromptOf(contentJson: string): string | null {
  try {
    const value: unknown = JSON.parse(contentJson)
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
    return stringOf((value as Record<string, unknown>).fullPrompt)
  } catch {
    return null
  }
}

/** 提示词 hash 覆盖整段正文，任何文字变化都会让旧生图请求失效。 */
export function live2dBoardPromptHash(prompt: string): string {
  return hashCanonical({ prompt })
}

export interface BoardPromptInput {
  feedback?: string
  model?: {
    connectionId: string
    modelId: string
  }
  sessionId?: string
  causedByRunId?: string
}

export interface BoardPromptServiceDeps {
  db: Database.Database
  clock: Clock
  projects: Live2DProjectService
  documents: Live2DDocumentService
  editRuns: Live2DEditRunService
  connections: Pick<ProviderConnectionService, 'list' | 'resolveModel'>
  assets: Pick<AssetService, 'ingestUpload'>
  agent: Pick<AgentHarness, 'createRun' | 'getRun' | 'createSession'>
}

interface VersionSourceRow {
  artwork_asset_id: string
  art_version_id: string | null
  prompt_version_id: string | null
  content_json: string
}

/** 首次生成与后续微调共用同一个提示词定义，只改变反馈和当前全文。 */
export class BoardPromptService {
  constructor(private readonly deps: BoardPromptServiceDeps) {}

  async createProposal(
    projectVersionId: string,
    input: BoardPromptInput,
    idempotencyKey: string,
    ids: RequestIds = { requestId: 'board-prompt', traceId: 'board-prompt' }
  ): Promise<{ agentRunId: string; sessionId: string }> {
    this.deps.projects.getVersion(projectVersionId)
    const document = this.preparationDocument(projectVersionId)
    const source = this.sourceOf(projectVersionId, document)
    const provider =
      input.model === undefined
        ? this.visionSelection()
        : this.resolveVisionModel(input.model.connectionId, input.model.modelId)
    const providerConnectionId = provider.providerConnectionId
    const feedback = input.feedback?.trim() ?? ''
    const session =
      input.sessionId === undefined
        ? await this.deps.agent.createSession(
            {
              entrypoint: 'live2d.prepare',
              scope: { kind: LIVE2D_DOCUMENT_AGENT_SCOPE, id: document.id },
              title: (feedback.length > 0 ? feedback : '角色板提示词').slice(0, 80)
            },
            `live2d.prepare.session:${idempotencyKey}`
          )
        : null
    let run: AgentRunRecord
    try {
      run = await this.deps.agent.createRun({
        definitionId: LIVE2D_BOARD_PROMPT_AGENT_ID,
        definitionVersion: LIVE2D_PREPARATION_DEFINITION_VERSION,
        scope: { kind: LIVE2D_DOCUMENT_AGENT_SCOPE, id: document.id },
        context: {
          projectVersionId,
          documentId: document.id,
          documentKind: 'preparation',
          subjectAssetId: source.artwork_asset_id,
          sourcePromptText: fullPromptOf(source.content_json),
          feedback: feedback.length > 0 ? feedback : null
        },
        provider: {
          connectionId: providerConnectionId,
          modelId: provider.modelId
        },
        ...(session === null
          ? input.sessionId === undefined
            ? {}
            : { sessionId: input.sessionId }
          : { sessionId: session.session.id }),
        ...(input.causedByRunId === undefined ? {} : { causedByRunId: input.causedByRunId }),
        idempotencyKey: `live2d.boardPrompt:${hashCanonical({
          documentId: document.id,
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
        throw new AppError('IDEMPOTENCY_KEY_REUSED', { scope: 'live2dBoardPrompt' })
      }
      throw error
    }
    void this.finalizePromptRun(run.id, {
      documentId: document.id,
      projectVersionId,
      feedback,
      ids
    }).catch((error: unknown) => {
      console.error('live2d board prompt finalize failed', {
        runId: run.id,
        code: error instanceof Error ? error.name : 'UNKNOWN',
        detail: error instanceof Error ? error.message.slice(0, 200) : 'unknown'
      })
    })
    return { agentRunId: run.id, sessionId: run.sessionId }
  }

  replaceManually(
    documentId: string,
    prompt: string,
    expectedRowVersion: number,
    ids: RequestIds
  ): Live2DDocumentDto {
    const document = this.deps.documents.get(documentId)
    if (document.kind !== 'preparation') {
      throw new AppError('REQUEST_INVALID', { reason: 'board prompt requires a preparation document' })
    }
    const parsed = live2dBoardPromptSchema.parse({
      schemaVersion: LIVE2D_BOARD_PROMPT_SCHEMA,
      prompt
    })
    return this.deps.documents.patch(
      document.id,
      {
        state: {
          ...withoutLegacyLayerArtKey(document.state),
          boardPrompt: parsed.prompt,
          boardPromptHash: live2dBoardPromptHash(parsed.prompt)
        }
      },
      expectedRowVersion,
      ids
    )
  }

  async uploadSource(
    documentId: string,
    input: {
      bytes: Buffer
      mediaType: 'image/png' | 'image/jpeg'
      originalName: string
    },
    expectedRowVersion: number,
    ids: RequestIds
  ): Promise<{ assetId: string; document: Live2DDocumentDto }> {
    const document = this.deps.documents.get(documentId)
    if (document.kind !== 'preparation') {
      throw new AppError('REQUEST_INVALID', { reason: 'source upload requires a preparation document' })
    }
    const ingested = await this.deps.assets.ingestUpload({
      bytes: input.bytes,
      declaredMime: input.mediaType,
      originalName: input.originalName,
      requestId: ids.requestId,
      traceId: ids.traceId
    })
    const updated = this.deps.documents.patch(
      document.id,
      {
        state: {
          ...withoutLegacyLayerArtKey(document.state),
          source: {
            kind: 'uploaded_asset',
            assetId: ingested.asset.id,
            artVersionId: null,
            promptVersionId: null
          }
        }
      },
      expectedRowVersion,
      ids
    )
    return { assetId: ingested.asset.id, document: updated }
  }

  private preparationDocument(projectVersionId: string): Live2DDocumentDto {
    const document = this.deps.documents
      .listVersionDocuments(projectVersionId)
      .find((candidate) => candidate.kind === 'preparation')
    if (document === undefined) {
      throw new AppError('RESOURCE_NOT_FOUND', { resource: 'live2dPreparationDocument' })
    }
    return document
  }

  private sourceOf(projectVersionId: string, document: Live2DDocumentDto): VersionSourceRow {
    const source =
      document.state.source !== null &&
      typeof document.state.source === 'object' &&
      !Array.isArray(document.state.source)
        ? (document.state.source as Record<string, unknown>)
        : null
    if (source?.kind === 'uploaded_asset') {
      const assetId = stringOf(source.assetId)
      if (assetId !== null) {
        return {
          artwork_asset_id: assetId,
          art_version_id: null,
          prompt_version_id: null,
          content_json: '{}'
        }
      }
    }
    const row = this.deps.db
      .prepare(
        `select a.artwork_asset_id, a.id as art_version_id, a.prompt_version_id, p.content_json
         from live2d_project_versions v
         join art_versions a on a.id = v.source_art_version_id
         join prompt_versions p on p.id = a.prompt_version_id
         where v.id = ?`
      )
      .get(projectVersionId) as VersionSourceRow | undefined
    if (row === undefined) {
      throw new AppError('RESOURCE_NOT_FOUND', { resource: 'live2dSourceArtwork' })
    }
    return row
  }

  /** 显式模型必须声明视觉能力：提示词代理同时读取来源立绘与当前角色板。 */
  private resolveVisionModel(connectionId: string, modelId: string): ProviderModelSelection {
    try {
      return this.deps.connections.resolveModel(connectionId, 'chat', modelId, { requireVision: true })
    } catch (error) {
      if (error instanceof AppError && error.code === 'PROVIDER_MODEL_NOT_AVAILABLE') {
        throw new AppError('PROVIDER_CAPABILITY_UNSUPPORTED', { capability: 'chat.vision' })
      }
      throw error
    }
  }

  private visionSelection(): ProviderModelSelection {
    for (const connection of this.deps.connections.list()) {
      if (!connection.enabled) continue
      try {
        return this.deps.connections.resolveModel(connection.id, 'chat', undefined, {
          requireVision: true
        })
      } catch (error) {
        if (error instanceof AppError && error.code === 'PROVIDER_MODEL_NOT_AVAILABLE') continue
        throw error
      }
    }
    throw new AppError('LIVE2D_AUDIT_PROVIDER_UNAVAILABLE', { reason: 'NO_VISION_CHAT_PROVIDER' })
  }

  private async finalizePromptRun(
    runId: string,
    expected: {
      documentId: string
      projectVersionId: string
      feedback: string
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
    if (run.output.proposalSchema !== LIVE2D_BOARD_PROMPT_SCHEMA) return
    const output = live2dBoardPromptSchema.parse(run.output.payload)
    const document = this.deps.documents.get(expected.documentId)
    if (document.contentHash !== run.baseHashes.live2dDocument) return
    const source = this.sourceOf(expected.projectVersionId, document)
    await this.deps.editRuns.recordCandidate({
      agentRunId: run.id,
      documentId: document.id,
      definitionId: LIVE2D_BOARD_PROMPT_AGENT_ID,
      definitionVersion: LIVE2D_PREPARATION_DEFINITION_VERSION,
      baseRowVersion: document.rowVersion,
      baseContentHash: document.contentHash,
      intent: expected.feedback.length > 0 ? expected.feedback : '生成角色板提示词',
      operationSource: 'ai',
      proposalSchema: LIVE2D_BOARD_PROMPT_SCHEMA,
      proposalHash: hashCanonical(output),
      context: {
        sourceAssetId: source.artwork_asset_id,
        sourcePromptVersionId: source.prompt_version_id,
        feedback: expected.feedback
      },
      candidateState: {
        ...withoutLegacyLayerArtKey(document.state),
        source:
          source.art_version_id === null
            ? {
                kind: 'uploaded_asset',
                assetId: source.artwork_asset_id,
                artVersionId: null,
                promptVersionId: null
              }
            : {
                kind: 'art_version',
                assetId: source.artwork_asset_id,
                artVersionId: source.art_version_id,
                promptVersionId: source.prompt_version_id
              },
        boardPrompt: output.prompt,
        boardPromptHash: live2dBoardPromptHash(output.prompt)
      },
      beforeAssetIds: [],
      afterAssetIds: [],
      evidence: {
        promptHash: live2dBoardPromptHash(output.prompt),
        providerConnectionId: run.provider?.connectionId ?? null,
        providerModelId: run.provider?.modelId ?? null
      },
      ids: expected.ids
    })
  }
}
