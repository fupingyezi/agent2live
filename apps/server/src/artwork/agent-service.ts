import type Database from 'better-sqlite3'
import {
  newId,
  promptReverseOutputSchema,
  promptSuggestionOutputSchema,
  promptSyncOutputSchema
} from '@agent2live/contracts'
import type { AgentHarness, AgentRunRecord } from '@agent2live/agent-runtime'
import type { AgentDomainRegistration } from '../agent/domain'
import {
  ARTWORK_IMAGE_GENERATE_ID,
  ARTWORK_PROMPT_REVERSE_ID,
  ARTWORK_PROMPT_SUGGESTION_ID,
  ARTWORK_PROMPT_SYNC_ID,
  type ArtworkPromptReverseSnapshot,
  type ArtworkPromptSuggestionSnapshot,
  type ArtworkPromptSyncSnapshot
} from '../agent/definitions/artwork'
import { AppError } from '../errors'
import { applyPromptSyncOutput } from '../prompt/sync'
import { buildReverseState, reverseContentHash } from '../prompt/reverse'
import { validateSuggestionOutput } from '../prompt/suggestion'
import type { AgentInvocationTracker } from '../agent/adapter'
import type { AuditService } from '../services/audit'
import type { Clock } from '../services/clock'
import { withEvents } from '../services/events-buffer'
import type { EventStore } from '../events/store'

const FINALIZE_POLL_MS = 100
const FINALIZE_GRACE_MS = 30_000

export interface ArtworkAgentServiceDeps {
  db: Database.Database
  clock: Clock
  harness: AgentHarness
  invocations: AgentInvocationTracker
  domain: AgentDomainRegistration
  audit: Pick<AuditService, 'append'>
  events: EventStore
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 把 completed proposal 收敛为立绘领域候选；tool_workflow 生成由工具自行落库。 */
export class ArtworkAgentService {
  constructor(private readonly deps: ArtworkAgentServiceDeps) {}

  watch(runId: string): void {
    void this.finalizeWhenTerminal(runId).catch(() => undefined)
  }

  async reconcileCompletedRuns(): Promise<void> {
    const rows = this.deps.db
      .prepare(
        `select r.* from agent_runs r
         where r.status = 'completed'
           and r.definition_id in (?, ?, ?)
           and not exists (
             select 1 from prompt_reverse_results x where x.agent_run_id = r.id
             union all
             select 1 from prompt_suggestions x where x.agent_run_id = r.id
             union all
             select 1 from prompt_sync_results x where x.agent_run_id = r.id
           )
         order by r.created_at asc limit 100`
      )
      .all(ARTWORK_PROMPT_REVERSE_ID, ARTWORK_PROMPT_SUGGESTION_ID, ARTWORK_PROMPT_SYNC_ID) as Array<{
      id: string
    }>
    for (const row of rows) {
      const run = await this.deps.harness.getRun(row.id)
      if (run) await this.finalizeCompletedRun(run).catch(() => undefined)
    }
  }

  async finalizeCompletedRun(run: AgentRunRecord): Promise<void> {
    if (run.status !== 'completed' || run.output?.kind !== 'proposal') return
    if (run.definitionId === ARTWORK_IMAGE_GENERATE_ID) return
    const snapshot = await this.deps.domain.resolveSnapshot(
      run.scope.id,
      run.context as Record<string, unknown>
    )
    if ((await this.deps.domain.verifyBase(run.scope.id, run.baseHashes)).length > 0) return
    const invocationId = this.deps.invocations.lastFor(run.id)
    if (!invocationId) return

    if (run.definitionId === ARTWORK_PROMPT_REVERSE_ID) {
      const output = promptReverseOutputSchema.parse(run.output.payload)
      this.recordReverse(run, snapshot.snapshot as ArtworkPromptReverseSnapshot, output, invocationId)
    } else if (run.definitionId === ARTWORK_PROMPT_SUGGESTION_ID) {
      const output = promptSuggestionOutputSchema.parse(run.output.payload)
      this.recordSuggestion(run, snapshot.snapshot as ArtworkPromptSuggestionSnapshot, output, invocationId)
    } else if (run.definitionId === ARTWORK_PROMPT_SYNC_ID) {
      const output = promptSyncOutputSchema.parse(run.output.payload)
      this.recordSync(run, snapshot.snapshot as ArtworkPromptSyncSnapshot, output)
    }
  }

  private async finalizeWhenTerminal(runId: string): Promise<void> {
    let run = await this.deps.harness.getRun(runId)
    if (!run) return
    const deadline = Date.now() + FINALIZE_GRACE_MS
    while (run.status === 'queued' || run.status === 'running' || run.status === 'waiting_child') {
      if (Date.now() >= deadline) return
      await delay(FINALIZE_POLL_MS)
      const next = await this.deps.harness.getRun(runId)
      if (!next) return
      run = next
    }
    await this.finalizeCompletedRun(run)
  }

  private recordReverse(
    run: AgentRunRecord,
    snapshot: ArtworkPromptReverseSnapshot,
    output: ReturnType<typeof promptReverseOutputSchema.parse>,
    invocationId: string
  ): void {
    const state = buildReverseState(snapshot.base, snapshot.submission, output, snapshot.brief)
    const contentHash = reverseContentHash(state)
    const id = newId('promptReverse')
    const now = this.deps.clock.now()
    withEvents(this.deps.db, this.deps.events, (events) => {
      this.deps.db
        .prepare(
          `insert into prompt_reverse_results
           (id, agent_run_id, art_project_id, input_submission_id, base_draft_id, base_draft_revision,
            base_draft_row_version, base_content_hash, state_json, content_hash, status,
            provider_invocation_id, created_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?)`
        )
        .run(
          id,
          run.id,
          run.scope.id,
          snapshot.submission.id,
          snapshot.baseDraftId,
          snapshot.baseDraftRevision,
          snapshot.baseDraftRowVersion,
          snapshot.baseContentHash,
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
        requestId: run.id,
        traceId: run.id,
        metadata: { contentHash, providerInvocationId: invocationId, agentRunId: run.id }
      })
      events.append({
        type: 'prompt.reverse.ready',
        scopeKind: 'project',
        scopeId: run.scope.id,
        payload: { reverseResultId: id, contentHash, agentRunId: run.id }
      })
    })
  }

  private recordSuggestion(
    run: AgentRunRecord,
    snapshot: ArtworkPromptSuggestionSnapshot,
    output: ReturnType<typeof promptSuggestionOutputSchema.parse>,
    invocationId: string
  ): void {
    validateSuggestionOutput(snapshot.base, output)
    const id = newId('promptSuggestion')
    const now = this.deps.clock.now()
    withEvents(this.deps.db, this.deps.events, (events) => {
      this.deps.db
        .prepare(
          `insert into prompt_suggestions
           (id, agent_run_id, base_kind, base_version_id, base_draft_id, base_draft_revision,
            base_draft_row_version, base_content_hash, operations_json, warnings_json, intent,
            status, provider_invocation_id, created_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?, ?)`
        )
        .run(
          id,
          run.id,
          snapshot.baseKind,
          snapshot.baseVersionId,
          snapshot.baseDraftId,
          snapshot.baseDraftId ? snapshot.baseRevision : null,
          snapshot.baseDraftRowVersion,
          snapshot.baseContentHash,
          JSON.stringify(output.operations),
          JSON.stringify(output.warnings),
          snapshot.intent,
          invocationId,
          now
        )
      this.deps.audit.append({
        actor: { kind: 'local-user' },
        action: 'prompt.suggestion.proposed',
        targetType: 'prompt_suggestion',
        targetId: id,
        outcome: 'success',
        requestId: run.id,
        traceId: run.id,
        metadata: { agentRunId: run.id, operations: output.operations.length }
      })
      events.append({
        type: 'prompt.suggestion.proposed',
        scopeKind: 'project',
        scopeId: run.scope.id,
        payload: { suggestionId: id, agentRunId: run.id }
      })
    })
  }

  private recordSync(
    run: AgentRunRecord,
    snapshot: ArtworkPromptSyncSnapshot,
    output: ReturnType<typeof promptSyncOutputSchema.parse>
  ): void {
    const result = applyPromptSyncOutput(
      {
        providerConnectionId: 'agent-runtime',
        source: snapshot.source,
        mode: snapshot.mode,
        state: snapshot.state
      },
      output
    )
    const id = newId('promptSync')
    const now = this.deps.clock.now()
    withEvents(this.deps.db, this.deps.events, (events) => {
      this.deps.db
        .prepare(
          `insert into prompt_sync_results
           (id, agent_run_id, art_project_id, draft_id, base_draft_revision,
            base_draft_row_version, base_content_hash, result_json, status, created_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, 'ready', ?)`
        )
        .run(
          id,
          run.id,
          run.scope.id,
          snapshot.draftId,
          snapshot.baseRevision,
          snapshot.baseDraftRowVersion,
          snapshot.baseContentHash,
          JSON.stringify(result),
          now
        )
      this.deps.audit.append({
        actor: { kind: 'local-user' },
        action: 'prompt.sync.completed',
        targetType: 'prompt_draft',
        targetId: snapshot.draftId,
        outcome: 'success',
        requestId: run.id,
        traceId: run.id,
        metadata: { agentRunId: run.id, conflicts: result.conflicts.length }
      })
      events.append({
        type: 'prompt.sync.completed',
        scopeKind: 'project',
        scopeId: run.scope.id,
        payload: { syncResultId: id, agentRunId: run.id }
      })
    })
  }
}
