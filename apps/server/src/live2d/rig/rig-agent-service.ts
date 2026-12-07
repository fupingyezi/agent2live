import type Database from 'better-sqlite3'
import {
  LIVE2D_RIG_AGENT_PROPOSAL_SCHEMA,
  hashCanonical,
  isTerminalRunStatus,
  live2dRigDocumentStateSchema,
  type Live2DEditRunDto,
  type StartLive2DRigAgentRunInput
} from '@agent2live/contracts'
import type { AgentHarness, AgentRunRecord } from '@agent2live/agent-runtime'
import {
  LIVE2D_RIG_AGENT_DEFINITION_VERSION,
  LIVE2D_RIG_OPTIMIZE_ID,
  live2dRigOptimizeDefinition
} from './agent-definitions'
import { LIVE2D_DOCUMENT_AGENT_SCOPE } from '../scope'
import { AppError } from '../../platform/errors'
import type { ProviderConnectionService } from '../../services/provider-connections'
import { resolveChatSelection } from '../preparation/planner'
import type { Live2DDocumentService } from '../documents'
import type { Live2DEditRunService } from '../edit-runs'
import type { Live2DProjectService } from '../projects'
import type { RigAgentAdapter } from './rig-agent-adapter'

const FINALIZE_POLL_INTERVAL_MS = 100

/** 收尾在定义墙钟之外只留短暂余量，避免卡在边界的运行永远停在运行中。 */
const FINALIZE_GRACE_MS = 30_000

const RECONCILE_LIMIT = 100

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function failureCode(error: unknown): string {
  if (isRecord(error)) {
    const code = error.code
    if (typeof code === 'string' && code.length > 0) return code.slice(0, 64)
  }
  return error instanceof Error ? error.name : 'UNKNOWN'
}

export interface RigAgentServiceDeps {
  db: Database.Database
  documents: Live2DDocumentService
  projects: Live2DProjectService
  editRuns: Live2DEditRunService
  connections: Pick<ProviderConnectionService, 'list' | 'resolveModel'>
  agent: Pick<AgentHarness, 'createRun' | 'getRun' | 'createSession'>
  adapter: RigAgentAdapter
}

/**
 * 绑定助手运行只创建共享 Harness 的编排运行并立即返回；候选由适配器在请求之外
 * 校验提案、基底与预览后写入编辑运行，接受前不改写绑定文档。
 */
export class RigAgentService {
  constructor(private readonly deps: RigAgentServiceDeps) {}

  async start(
    rigDocumentId: string,
    input: StartLive2DRigAgentRunInput,
    idempotencyKey: string
  ): Promise<{
    agentRunId: string
    sessionId: string
    model: { connectionId: string; modelId: string }
  }> {
    const intent = input.intent.trim()
    if (intent.length === 0) {
      throw new AppError('REQUEST_INVALID', { reason: 'intent must not be blank' })
    }
    const document = this.deps.documents.get(rigDocumentId)
    if (document.kind !== 'rig') {
      throw new AppError('REQUEST_INVALID', { reason: 'rig agent runs require a rig document' })
    }
    const version = this.deps.projects.getVersion(document.live2dProjectVersionId)
    if (document.rowVersion !== input.expectedDocumentRowVersion) {
      throw new AppError('ROW_VERSION_CONFLICT', {
        expected: input.expectedDocumentRowVersion,
        actual: document.rowVersion
      })
    }
    const state = live2dRigDocumentStateSchema.safeParse(document.state)
    if (!state.success) {
      throw new AppError('REQUEST_INVALID', { reason: 'rig document has no valid rig state' })
    }
    const targetPartIds = [...new Set(input.targetPartIds)]
    if (targetPartIds.length !== input.targetPartIds.length) {
      throw new AppError('REQUEST_INVALID', { reason: 'target part ids must be unique' })
    }
    const knownPartIds = new Set(state.data.parts.map((part) => part.id))
    const foreign = targetPartIds.filter((partId) => !knownPartIds.has(partId))
    if (foreign.length > 0) {
      throw new AppError('REQUEST_INVALID', {
        reason: `target parts are not in the document: ${foreign.join(', ')}`.slice(0, 200)
      })
    }
    const selection =
      input.model === undefined
        ? resolveChatSelection(this.deps.connections)
        : this.deps.connections.resolveModel(input.model.connectionId, 'chat', input.model.modelId)
    if (selection === null) {
      throw new AppError('PROVIDER_NOT_CONFIGURED', {})
    }
    const context: Record<string, unknown> = {
      projectVersionId: version.id,
      documentId: document.id,
      documentKind: 'rig',
      intent,
      targetPartIds,
      baseRowVersion: document.rowVersion,
      baseContentHash: document.contentHash
    }
    const session =
      input.sessionId === undefined
        ? await this.deps.agent.createSession(
            {
              surface: 'live2d.rig',
              scope: { kind: LIVE2D_DOCUMENT_AGENT_SCOPE, id: document.id },
              title: intent.slice(0, 80)
            },
            `live2d.rig.session:${idempotencyKey}`
          )
        : null
    let run: AgentRunRecord
    try {
      run = await this.deps.agent.createRun({
        definitionId: LIVE2D_RIG_OPTIMIZE_ID,
        definitionVersion: LIVE2D_RIG_AGENT_DEFINITION_VERSION,
        scope: { kind: LIVE2D_DOCUMENT_AGENT_SCOPE, id: document.id },
        context,
        provider: { connectionId: selection.providerConnectionId, modelId: selection.modelId },
        ...(session === null
          ? input.sessionId === undefined
            ? {}
            : { sessionId: input.sessionId }
          : { sessionId: session.session.id }),
        ...(input.causedByRunId === undefined ? {} : { causedByRunId: input.causedByRunId }),
        idempotencyKey: `live2d.rig.optimize:${hashCanonical({
          projectVersionId: version.id,
          documentId: document.id,
          intent,
          targetPartIds,
          baseRowVersion: document.rowVersion,
          baseContentHash: document.contentHash,
          providerConnectionId: selection.providerConnectionId,
          providerModelId: selection.modelId,
          idempotencyKey
        }).slice(0, 64)}`
      })
    } catch (error) {
      if (isRecord(error) && error.code === 'IDEMPOTENCY_KEY_REUSED') {
        throw new AppError('IDEMPOTENCY_KEY_REUSED', { scope: 'live2dRigAgent' })
      }
      throw error
    }
    if (this.deps.editRuns.findByAgentRunId(run.id) === null) {
      void this.finalizeRun(run.id).catch((error: unknown) => {
        console.error('live2d rig agent finalize failed', {
          runId: run.id,
          code: failureCode(error)
        })
      })
    }
    return {
      agentRunId: run.id,
      sessionId: run.sessionId,
      model: { connectionId: selection.providerConnectionId, modelId: selection.modelId }
    }
  }

  listCandidates(documentId: string): Live2DEditRunDto[] {
    const document = this.deps.documents.get(documentId)
    if (document.kind !== 'rig') {
      throw new AppError('REQUEST_INVALID', { reason: 'rig candidates require a rig document' })
    }
    return this.deps.editRuns.listForDocument(document.id, {
      proposalSchemas: [LIVE2D_RIG_AGENT_PROPOSAL_SCHEMA],
      definitionIds: [LIVE2D_RIG_OPTIMIZE_ID]
    })
  }

  /** 启动扫描补齐崩溃窗口：已完成但没有候选的运行按同一收尾逻辑补记一次。 */
  async reconcile(): Promise<void> {
    const rows = this.deps.db
      .prepare(
        `select id from agent_runs
         where definition_id = ? and definition_version = ?
           and status = 'completed' and scope_kind = 'live2dDocument'
           and not exists (select 1 from live2d_edit_runs where agent_run_id = agent_runs.id)
         order by created_at asc
         limit ?`
      )
      .all(LIVE2D_RIG_OPTIMIZE_ID, LIVE2D_RIG_AGENT_DEFINITION_VERSION, RECONCILE_LIMIT) as Array<{
      id: string
    }>
    for (const row of rows) {
      try {
        const run = await this.deps.agent.getRun(row.id)
        if (run === null) continue
        await this.deps.adapter.finalizeCompletedRun(run)
      } catch (error) {
        console.error('live2d rig agent reconcile failed', {
          runId: row.id,
          code: failureCode(error)
        })
      }
    }
  }

  private async finalizeRun(runId: string): Promise<void> {
    let run = await this.deps.agent.getRun(runId)
    if (run === null) return
    const deadline = Date.now() + live2dRigOptimizeDefinition.limits.maxWallTimeMs + FINALIZE_GRACE_MS
    while (!isTerminalRunStatus(run.status)) {
      if (Date.now() >= deadline) return
      await delay(FINALIZE_POLL_INTERVAL_MS)
      const next = await this.deps.agent.getRun(runId)
      if (next === null) return
      run = next
    }
    if (run.status !== 'completed') return
    await this.deps.adapter.finalizeCompletedRun(run)
  }
}
