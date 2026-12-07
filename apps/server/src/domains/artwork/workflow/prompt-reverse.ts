import type Database from 'better-sqlite3'
import {
  newId,
  promptReverseOutputSchema,
  promptSpecSchema,
  type PromptReverseOutput,
  type PromptReverseResultDto,
  type PromptReverseResultStatus,
  type PromptSpecV2
} from '@agent2live/contracts'
import { AgentRuntimeError, type AgentHarness, type AgentRunRecord } from '@agent2live/agent-runtime'
import { ARTWORK_AGENT_DEFINITION_VERSION, ARTWORK_PROMPT_REVERSE_ID } from '../agent/agent-definitions'
import { createPromptReverseProjection, type PromptReverseSnapshot } from '../agent/prompt-reverse-projection'
import type { AgentInvocationTracker } from '../../../platform/agent/contracts'
import { AppError } from '../../../platform/errors'
import { withEvents } from '../../../platform/services/events-buffer'
import type { EventStore } from '../../../platform/events/store'
import type { Clock } from '../../../platform/services/clock'
import type { JobHandlerContext } from '../../../platform/jobs/types'
import {
  assertBriefProjection,
  buildReverseState,
  mergeReverseBlocks,
  normalizeLegacyFullPrompt,
  reverseContentHash
} from '../../prompt'
import type { AuditService } from '../../../platform/services/audit'
import type { CharacterBriefService } from '../../character'
import type { PromptDraftDto, PromptDraftService, PromptSubmissionRepository } from '../../prompt'
import type { ProviderConnectionService } from '../../provider'
import type { RequestIds } from '../../../platform/services/request-ids'

export type { PromptReverseResultDto, PromptReverseResultStatus }

interface PromptReversePayload {
  artProjectId: string
  inputSubmissionId: string
  characterBriefVersionId: string | null
  baseDraftId: string
  baseDraftRevision: number
  baseDraftRowVersion: number
  baseContentHash: string
  providerConnectionId: string
  model: {
    providerConnectionId: string
    modelId: string
    adapter: 'openai-compatible' | 'seedream' | 'mock'
    capabilities: {
      chat?: { maxImages: number; maxPromptChars: number; supportsVision: boolean } | undefined
    }
  }
  mockProtocol: boolean
}

interface PromptReverseResultRow {
  id: string
  agent_run_id: string
  art_project_id: string
  input_submission_id: string
  base_draft_id: string
  base_draft_revision: number
  base_draft_row_version: number
  base_content_hash: string
  state_json: string
  content_hash: string
  status: PromptReverseResultStatus
  provider_invocation_id: string
  created_at: number
  applied_at: number | null
}

/** 反推运行只依赖共享 Harness 与调用记录，不持有完整运行时装配。 */
interface PromptReverseAgent {
  harness: AgentHarness
  invocations: AgentInvocationTracker
}

export interface PromptReverseDeps {
  db: Database.Database
  clock: Clock
  drafts: PromptDraftService
  submissions: PromptSubmissionRepository
  briefs: CharacterBriefService
  connections: ProviderConnectionService
  audit: AuditService
  events: EventStore
  agent: PromptReverseAgent
}

function storedState(raw: string): PromptSpecV2 {
  try {
    return normalizeLegacyFullPrompt(promptSpecSchema.parse(JSON.parse(raw)))
  } catch {
    throw new AppError('SYS_INTERNAL', {})
  }
}

/** run 终态收敛到反推既有错误码；Provider 的稳定错误码原样透传。 */
function agentFailure(record: AgentRunRecord, payload: PromptReversePayload): AppError {
  const code = record.errorCode ?? 'SYS_INTERNAL'
  if (code === 'PROVIDER_CAPABILITY_UNSUPPORTED') {
    // 该错误码的 details 强制要求 capability；网关只处理 chat。
    return new AppError(code, { capability: 'chat' })
  }
  if (code.startsWith('PROVIDER_')) return new AppError(code, {})
  switch (code) {
    case 'AGENT_PROVIDER_FAILED':
      return new AppError('PROVIDER_UNAVAILABLE', {})
    case 'AGENT_OUTPUT_SCHEMA_INVALID':
      return new AppError('PROMPT_REVERSE_INVALID_OUTPUT', { attempt: 1 })
    case 'CONTEXT_BUDGET_EXCEEDED':
      return new AppError('CONTEXT_BUDGET_EXCEEDED', {})
    case 'AGENT_BUDGET_EXHAUSTED':
      return new AppError('PROVIDER_TIMEOUT', {})
    case 'AGENT_RESUME_BASE_CHANGED':
      return new AppError('PROMPT_REVERSE_STALE', {
        baseDraftRowVersion: payload.baseDraftRowVersion,
        currentDraftRowVersion: null
      })
    default:
      return new AppError('SYS_INTERNAL', {})
  }
}

export class PromptReverseService {
  constructor(private readonly deps: PromptReverseDeps) {}

  prepare(
    projectId: string,
    input: {
      providerConnectionId: string
      modelId?: string | undefined
      inputSubmissionId?: string | undefined
    },
    _key: string
  ): {
    payload: PromptReversePayload
    base: { revision: number; rowVersion: number }
  } {
    const draft = this.deps.drafts.getActiveRow(projectId)
    if (!draft) throw new AppError('PROMPT_DRAFT_REQUIRED', { artProjectId: projectId })
    if (!draft.input_submission_id) throw new AppError('PROMPT_INPUT_REQUIRED', { artProjectId: projectId })
    if (input.inputSubmissionId && input.inputSubmissionId !== draft.input_submission_id) {
      throw new AppError('PROMPT_INPUT_REQUIRED', { artProjectId: projectId })
    }
    const state = storedState(draft.state_json)
    if (state.lockAll) throw new AppError('PROMPT_BLOCK_LOCKED', { blockId: '*' })
    const submission = this.deps.submissions.get(projectId, draft.input_submission_id)
    const selection = this.deps.connections.resolveModel(input.providerConnectionId, 'chat', input.modelId, {
      requireVision: state.materialRefs.length > 0
    })
    return {
      payload: {
        artProjectId: projectId,
        inputSubmissionId: draft.input_submission_id,
        characterBriefVersionId: submission.characterBriefVersionId,
        baseDraftId: draft.id,
        baseDraftRevision: draft.revision,
        baseDraftRowVersion: draft.row_version,
        baseContentHash: draft.content_hash,
        providerConnectionId: selection.providerConnectionId,
        model: selection,
        mockProtocol: selection.adapter === 'mock'
      },
      base: { revision: draft.revision, rowVersion: draft.row_version }
    }
  }

  async run(context: JobHandlerContext<PromptReversePayload>): Promise<{ reverseResultId: string }> {
    const payload = context.payload
    const draft = this.deps.drafts.getRow(payload.artProjectId, payload.baseDraftId)
    if (
      draft.status !== 'active' ||
      draft.revision !== payload.baseDraftRevision ||
      draft.content_hash !== payload.baseContentHash
    ) {
      throw new AppError('PROMPT_REVERSE_STALE', {
        baseDraftRowVersion: payload.baseDraftRowVersion,
        currentDraftRowVersion: draft.status === 'active' ? draft.row_version : null
      })
    }
    const base = storedState(draft.state_json)
    const submission = this.deps.submissions.get(payload.artProjectId, payload.inputSubmissionId)
    if (submission.characterBriefVersionId !== payload.characterBriefVersionId) {
      throw new AppError('PROMPT_REVERSE_STALE', {
        baseDraftRowVersion: payload.baseDraftRowVersion,
        currentDraftRowVersion: draft.row_version
      })
    }
    const brief = submission.characterBriefVersionId
      ? this.deps.briefs.get(submission.characterBriefVersionId)
      : null
    const capabilities = payload.model.capabilities.chat
    if (!capabilities) {
      throw new AppError('PROVIDER_CAPABILITY_UNSUPPORTED', { capability: 'chat' })
    }
    const snapshot: PromptReverseSnapshot = {
      base,
      submission,
      brief,
      maxImages: capabilities.maxImages,
      maxPromptChars: capabilities.maxPromptChars,
      mockProtocol: payload.mockProtocol
    }
    const projection = createPromptReverseProjection(
      ARTWORK_PROMPT_REVERSE_ID,
      ARTWORK_AGENT_DEFINITION_VERSION
    )
    // 投影同时是长度闸门；先渲染一次以保留 length/limit 明细并避免创建注定失败的 run。
    try {
      projection.project({ snapshot, steers: [], injected: [] })
    } catch (error) {
      if (error instanceof AgentRuntimeError) throw new AppError(error.code, error.details)
      throw error
    }
    const run = await this.deps.agent.harness.createRun({
      definitionId: ARTWORK_PROMPT_REVERSE_ID,
      definitionVersion: ARTWORK_AGENT_DEFINITION_VERSION,
      scope: { kind: 'artProject', id: payload.artProjectId },
      context: { ...snapshot },
      provider: { connectionId: payload.providerConnectionId, modelId: payload.model.modelId },
      idempotencyKey: `prompt.reverse:${context.jobId}:${context.attempt}`
    })
    context.progress(10, 'calling provider')
    const settled = await this.deps.agent.harness.awaitTerminal(run.id, context.signal)
    context.progress(70, 'validating output')
    if (settled.status !== 'completed') throw agentFailure(settled, payload)
    if (settled.output === null || settled.output.kind !== 'proposal') {
      throw new AppError('PROMPT_REVERSE_INVALID_OUTPUT', { attempt: 1 })
    }
    let output: PromptReverseOutput
    try {
      output = promptReverseOutputSchema.parse(settled.output.payload)
    } catch {
      throw new AppError('PROMPT_REVERSE_INVALID_OUTPUT', { attempt: 1 })
    }
    const invocationId = this.deps.agent.invocations.lastFor(run.id)
    if (!invocationId) throw new AppError('SYS_INTERNAL', {})
    const state = buildReverseState(base, submission, output, brief)
    const contentHash = reverseContentHash(state)
    const id = newId('promptReverse')
    const now = this.deps.clock.now()
    withEvents(this.deps.db, this.deps.events, (events) => {
      this.deps.db
        .prepare(
          `insert into prompt_reverse_results
           (id, agent_run_id, art_project_id, input_submission_id, base_draft_id, base_draft_revision, base_draft_row_version,
            base_content_hash, state_json, content_hash, status, provider_invocation_id, created_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?)`
        )
        .run(
          id,
          run.id,
          payload.artProjectId,
          payload.inputSubmissionId,
          payload.baseDraftId,
          payload.baseDraftRevision,
          payload.baseDraftRowVersion,
          payload.baseContentHash,
          JSON.stringify(state),
          contentHash,
          invocationId,
          now
        )
      this.deps.audit.append({
        actor: { kind: 'local-user' },
        action: 'prompt.reverse.ready',
        targetType: 'prompt_reverse_result',
        targetId: id,
        outcome: 'success',
        requestId: context.jobId,
        traceId: context.jobId,
        metadata: {
          contentHash,
          providerInvocationId: invocationId,
          agentRunId: run.id,
          warnings: output.warnings.length
        }
      })
      events.append({
        type: 'prompt.reverse.ready',
        scopeKind: 'project',
        scopeId: payload.artProjectId,
        payload: { reverseResultId: id, contentHash }
      })
    })
    context.progress(100, 'ready')
    return { reverseResultId: id }
  }

  apply(
    resultId: string,
    expectedRowVersion: number,
    ids: RequestIds,
    blockIds?: string[]
  ): { result: PromptReverseResultDto; draft: PromptDraftDto } {
    return withEvents(this.deps.db, this.deps.events, (events) => {
      const resultRow = this.requireRow(resultId)
      if (resultRow.status !== 'ready') {
        throw new AppError('PROMPT_REVERSE_RESOLVED', { status: resultRow.status })
      }
      const draft = this.deps.drafts.getActiveRow(resultRow.art_project_id)
      if (!draft) {
        throw new AppError('PROMPT_REVERSE_STALE', {
          baseDraftRowVersion: resultRow.base_draft_row_version,
          currentDraftRowVersion: null
        })
      }
      if (draft.id !== resultRow.base_draft_id || draft.content_hash !== resultRow.base_content_hash) {
        throw new AppError('PROMPT_REVERSE_STALE', {
          baseDraftRowVersion: resultRow.base_draft_row_version,
          currentDraftRowVersion: draft.row_version
        })
      }
      if (draft.row_version !== expectedRowVersion) {
        throw new AppError('ROW_VERSION_CONFLICT', {
          expected: expectedRowVersion,
          actual: draft.row_version
        })
      }
      const proposal = storedState(resultRow.state_json)
      if (reverseContentHash(proposal) !== resultRow.content_hash) throw new AppError('SYS_INTERNAL', {})
      const state =
        blockIds === undefined
          ? proposal
          : mergeReverseBlocks(storedState(draft.state_json), proposal, blockIds)
      const submission = this.deps.submissions.get(resultRow.art_project_id, resultRow.input_submission_id)
      const brief = submission.characterBriefVersionId
        ? this.deps.briefs.get(submission.characterBriefVersionId)
        : null
      if (brief) {
        assertBriefProjection(state, brief.content)
      } else if (state.blocks.some((block) => block.source === 'character-brief')) {
        throw new AppError('PROMPT_BRIEF_PROJECTION_STALE', {})
      }
      const contentHash = reverseContentHash(state)
      const now = this.deps.clock.now()
      const updated = this.deps.db
        .prepare(
          `update prompt_drafts set state_json = ?, content_hash = ?, revision = revision + 1,
           updated_at = ?, row_version = row_version + 1
           where id = ? and row_version = ? and status = 'active'`
        )
        .run(JSON.stringify(state), contentHash, now, draft.id, expectedRowVersion)
      if (updated.changes !== 1) {
        throw new AppError('ROW_VERSION_CONFLICT', {
          expected: expectedRowVersion,
          actual: draft.row_version
        })
      }
      const resolved = this.deps.db
        .prepare(
          `update prompt_reverse_results set status = 'applied', applied_at = ? where id = ? and status = 'ready'`
        )
        .run(now, resultId)
      if (resolved.changes !== 1) throw new AppError('PROMPT_REVERSE_RESOLVED', { status: 'applied' })
      this.deps.audit.append({
        actor: { kind: 'local-user' },
        action: 'prompt.reverse.applied',
        targetType: 'prompt_reverse_result',
        targetId: resultId,
        outcome: 'success',
        requestId: ids.requestId,
        traceId: ids.traceId,
        metadata: { contentHash }
      })
      events.append({
        type: 'prompt.reverse.applied',
        scopeKind: 'project',
        scopeId: resultRow.art_project_id,
        payload: { reverseResultId: resultId, contentHash }
      })
      return { result: this.get(resultId), draft: this.deps.drafts.requireDraft(draft.id) }
    })
  }

  discard(resultId: string, ids: RequestIds): PromptReverseResultDto {
    return withEvents(this.deps.db, this.deps.events, (events) => {
      const row = this.requireRow(resultId)
      if (row.status === 'discarded') return this.get(resultId)
      if (row.status === 'applied') throw new AppError('PROMPT_REVERSE_RESOLVED', { status: 'applied' })
      const changed = this.deps.db
        .prepare(`update prompt_reverse_results set status = 'discarded' where id = ? and status = 'ready'`)
        .run(resultId)
      if (changed.changes !== 1) throw new AppError('PROMPT_REVERSE_RESOLVED', { status: 'applied' })
      this.deps.audit.append({
        actor: { kind: 'local-user' },
        action: 'prompt.reverse.discarded',
        targetType: 'prompt_reverse_result',
        targetId: resultId,
        outcome: 'success',
        requestId: ids.requestId,
        traceId: ids.traceId,
        metadata: {}
      })
      events.append({
        type: 'prompt.reverse.discarded',
        scopeKind: 'project',
        scopeId: row.art_project_id,
        payload: { reverseResultId: resultId }
      })
      return this.get(resultId)
    })
  }

  get(resultId: string): PromptReverseResultDto {
    return this.toDto(this.requireRow(resultId), true)
  }

  getByAgentRunId(agentRunId: string): PromptReverseResultDto {
    const row = this.deps.db
      .prepare('select * from prompt_reverse_results where agent_run_id = ?')
      .get(agentRunId) as PromptReverseResultRow | undefined
    if (!row) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'promptReverseResult' })
    return this.toDto(row, true)
  }

  list(
    projectId: string,
    query: { status?: PromptReverseResultStatus | undefined; limit: number }
  ): { items: PromptReverseResultDto[] } {
    const rows = query.status
      ? (this.deps.db
          .prepare(
            `select * from prompt_reverse_results where art_project_id = ? and status = ?
             order by created_at desc, id desc limit ?`
          )
          .all(projectId, query.status, query.limit) as PromptReverseResultRow[])
      : (this.deps.db
          .prepare(
            `select * from prompt_reverse_results where art_project_id = ?
             order by created_at desc, id desc limit ?`
          )
          .all(projectId, query.limit) as PromptReverseResultRow[])
    return { items: rows.map((row) => this.toDto(row, false)) }
  }

  private requireRow(resultId: string): PromptReverseResultRow {
    const row = this.deps.db.prepare('select * from prompt_reverse_results where id = ?').get(resultId) as
      | PromptReverseResultRow
      | undefined
    if (!row) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'promptReverseResult' })
    return row
  }

  private toDto(row: PromptReverseResultRow, includeState: boolean): PromptReverseResultDto {
    return {
      id: row.id,
      agentRunId: row.agent_run_id,
      artProjectId: row.art_project_id,
      inputSubmissionId: row.input_submission_id,
      baseDraftId: row.base_draft_id,
      baseDraftRevision: row.base_draft_revision,
      baseDraftRowVersion: row.base_draft_row_version,
      baseContentHash: row.base_content_hash,
      state: includeState ? storedState(row.state_json) : null,
      contentHash: row.content_hash,
      status: row.status,
      createdAt: row.created_at
    }
  }
}
