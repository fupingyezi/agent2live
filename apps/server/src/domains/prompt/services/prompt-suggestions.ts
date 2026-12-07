import type Database from 'better-sqlite3'
import {
  promptSpecSchema,
  promptSuggestionOutputSchema,
  type PromptSpecV2,
  type PromptSuggestionDto,
  type PromptSuggestionOutput,
  type PromptSuggestionStatus
} from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'
import { withEvents } from '../../../platform/services/events-buffer'
import type { EventStore } from '../../../platform/events/store'
import type { Clock } from '../../../platform/services/clock'
import type { AuditService } from '../../../platform/services/audit'
import type { CharacterBriefService } from '../../character'
import type { ProjectService } from '../../character'
import { normalizeSpecForSubmission, type PromptDraftDto, type PromptDraftService } from './prompt-drafts'
import type { PromptVersionDto, PromptVersionService } from './prompt-versions'
import type { PromptSubmissionRepository } from './prompt-submissions'
import type { RequestIds } from '../../../platform/services/request-ids'
import { specContentHash } from '../engine/compile'
import { normalizeLegacyFullPrompt } from '../engine/full-prompt'
import { applyPromptOperations } from '../engine/apply-operations'

export type { PromptSuggestionDto, PromptSuggestionStatus }

interface PromptSuggestionRow {
  id: string
  agent_run_id: string
  art_project_id: string
  base_kind: 'prompt_version' | 'prompt_draft'
  base_version_id: string | null
  base_draft_id: string | null
  base_draft_revision: number | null
  base_draft_row_version: number | null
  base_content_hash: string
  operations_json: string
  warnings_json: string
  intent: string
  status: PromptSuggestionStatus
  accepted_draft_id: string | null
  accepted_draft_revision: number | null
  created_at: number
  resolved_at: number | null
}

export interface PromptSuggestionDeps {
  db: Database.Database
  clock: Clock
  projects: ProjectService
  versions: PromptVersionService
  drafts: PromptDraftService
  submissions: PromptSubmissionRepository
  briefs: CharacterBriefService
  audit: AuditService
  events: EventStore
}

function baseLabel(kind: PromptSuggestionRow['base_kind']): 'draft' | 'version' {
  return kind === 'prompt_version' ? 'version' : 'draft'
}

export class PromptSuggestionService {
  constructor(private readonly deps: PromptSuggestionDeps) {}

  accept(
    suggestionId: string,
    expectedDraftRowVersion: number | null,
    ids: RequestIds,
    operationIndexes?: number[]
  ): { suggestion: PromptSuggestionDto; draft: PromptDraftDto } {
    const suggestion = this.get(suggestionId)
    if (suggestion.status !== 'proposed') {
      throw new AppError('PROMPT_SUGGESTION_RESOLVED', { status: suggestion.status })
    }
    const appliedIndexes =
      operationIndexes === undefined
        ? suggestion.operations.map((_, index) => index)
        : [...operationIndexes].sort((left, right) => left - right)
    const selectedOperations = appliedIndexes.map((index) => {
      const operation = suggestion.operations[index]
      if (!operation) {
        throw new AppError('REQUEST_INVALID', {
          reason: `operation index ${index} is out of range`
        })
      }
      return operation
    })

    let base: PromptSpecV2
    let version: PromptVersionDto | null = null
    if (suggestion.baseKind === 'prompt_version') {
      version = this.requireVersion(suggestion.baseVersionId!)
      base = version.state
      if (version.contentHash !== suggestion.baseContentHash) {
        this.markStale(suggestionId, ids)
      }
    } else {
      const baseDraft = this.deps.drafts.getRow(suggestion.artProjectId, suggestion.baseDraftId!)
      base = this.parseStoredState(baseDraft.state_json)
    }

    let draft = this.deps.drafts.getActiveRow(suggestion.artProjectId)
    if (suggestion.baseKind === 'prompt_draft') {
      if (
        !draft ||
        draft.id !== suggestion.baseDraftId ||
        draft.content_hash !== suggestion.baseContentHash
      ) {
        this.markStale(suggestionId, ids)
      }
      const active = draft!
      if (expectedDraftRowVersion === null || expectedDraftRowVersion !== active.row_version) {
        throw new AppError('ROW_VERSION_CONFLICT', {
          expected: expectedDraftRowVersion ?? 0,
          actual: active.row_version
        })
      }
    } else if (draft) {
      if (draft.base_version_id !== version!.id || draft.content_hash !== suggestion.baseContentHash) {
        this.markStale(suggestionId, ids)
      }
      if (expectedDraftRowVersion === null || expectedDraftRowVersion !== draft.row_version) {
        throw new AppError('ROW_VERSION_CONFLICT', {
          expected: expectedDraftRowVersion ?? 0,
          actual: draft.row_version
        })
      }
    } else if (expectedDraftRowVersion !== null) {
      throw new AppError('REQUEST_INVALID', {
        reason: 'expectedDraftRowVersion must be null when no active draft exists'
      })
    }

    let next: PromptSpecV2
    try {
      next = applyPromptOperations(base, selectedOperations, {
        source: 'ai-suggestion',
        respectLockAll: true
      })
    } catch (error) {
      if (error instanceof AppError && error.code === 'PROMPT_OPERATION_STALE') {
        if (operationIndexes !== undefined) {
          throw new AppError('REQUEST_INVALID', {
            reason: 'selected operations cannot be applied to the current base'
          })
        }
        this.markStale(suggestionId, ids)
      }
      throw error
    }

    if (selectedOperations.some((operation) => operation.op !== 'setWeight')) {
      // Accepted suggestions change block text without going through the AI prompt sync.
      // Derive fullPrompt from the accepted blocks so the two representations cannot drift apart.
      next = { ...next, fullPrompt: '' }
    }
    const submissionId = version ? version.inputSubmissionId : draft!.input_submission_id
    if (!submissionId) {
      throw new AppError('PROMPT_INPUT_REQUIRED', { artProjectId: suggestion.artProjectId })
    }
    const submission = this.deps.submissions.get(suggestion.artProjectId, submissionId)
    const brief = submission.characterBriefVersionId
      ? this.deps.briefs.get(submission.characterBriefVersionId)
      : null
    const normalized = normalizeSpecForSubmission(next, submission, brief)
    const contentHash = specContentHash(normalized)
    const now = this.deps.clock.now()

    return withEvents(this.deps.db, this.deps.events, (events) => {
      let target = draft
      if (!target) {
        target = this.deps.drafts.insertFromVersion(suggestion.artProjectId, version!, now)
        this.deps.audit.append({
          actor: { kind: 'local-user' },
          action: 'prompt.draft.created',
          targetType: 'prompt_draft',
          targetId: target.id,
          outcome: 'success',
          requestId: ids.requestId,
          traceId: ids.traceId,
          metadata: { base: 'version' }
        })
        events.append({
          type: 'prompt.draft.created',
          scopeKind: 'project',
          scopeId: suggestion.artProjectId,
          payload: { draftId: target.id }
        })
      }
      const updated = this.deps.db
        .prepare(
          `update prompt_drafts set state_json = ?, content_hash = ?, revision = revision + 1,
           updated_at = ?, row_version = row_version + 1
           where id = ? and status = 'active' and row_version = ?`
        )
        .run(JSON.stringify(normalized), contentHash, now, target.id, target.row_version)
      if (updated.changes !== 1) {
        const actual = this.deps.drafts.getRow(suggestion.artProjectId, target.id).row_version
        throw new AppError('ROW_VERSION_CONFLICT', { expected: target.row_version, actual })
      }
      const resolved = this.deps.db
        .prepare(
          `update prompt_suggestions set status = 'accepted', accepted_draft_id = ?, accepted_draft_revision = ?,
           resolved_at = ? where id = ? and status = 'proposed'`
        )
        .run(target.id, target.revision + 1, now, suggestionId)
      if (resolved.changes !== 1) {
        throw new AppError('PROMPT_SUGGESTION_RESOLVED', { status: 'accepted' })
      }
      this.deps.audit.append({
        actor: { kind: 'local-user' },
        action: 'prompt.suggestion.accepted',
        targetType: 'prompt_suggestion',
        targetId: suggestionId,
        outcome: 'success',
        requestId: ids.requestId,
        traceId: ids.traceId,
        metadata: {
          base: baseLabel(suggestion.baseKind),
          operations: selectedOperations.length,
          totalOperations: suggestion.operations.length,
          operationIndexes: appliedIndexes.join(',')
        }
      })
      events.append({
        type: 'prompt.suggestion.accepted',
        scopeKind: 'project',
        scopeId: suggestion.artProjectId,
        payload: { suggestionId, draftId: target.id }
      })
      return {
        suggestion: this.get(suggestionId),
        draft: this.deps.drafts.requireDraft(target.id)
      }
    })
  }

  reject(suggestionId: string, ids: RequestIds): PromptSuggestionDto {
    return withEvents(this.deps.db, this.deps.events, (events) => {
      const row = this.get(suggestionId)
      if (row.status === 'rejected') return this.get(suggestionId)
      if (row.status !== 'proposed') {
        throw new AppError('PROMPT_SUGGESTION_RESOLVED', { status: row.status })
      }
      const now = this.deps.clock.now()
      const changed = this.deps.db
        .prepare(
          `update prompt_suggestions set status = 'rejected', resolved_at = ? where id = ? and status = 'proposed'`
        )
        .run(now, suggestionId)
      if (changed.changes !== 1) {
        throw new AppError('PROMPT_SUGGESTION_RESOLVED', { status: 'rejected' })
      }
      this.deps.audit.append({
        actor: { kind: 'local-user' },
        action: 'prompt.suggestion.rejected',
        targetType: 'prompt_suggestion',
        targetId: suggestionId,
        outcome: 'success',
        requestId: ids.requestId,
        traceId: ids.traceId,
        metadata: {}
      })
      events.append({
        type: 'prompt.suggestion.rejected',
        scopeKind: 'project',
        scopeId: row.artProjectId,
        payload: { suggestionId }
      })
      return this.get(suggestionId)
    })
  }

  get(suggestionId: string): PromptSuggestionDto {
    return this.requireRow(suggestionId)
  }

  getByAgentRunId(agentRunId: string): PromptSuggestionDto {
    const row = this.deps.db
      .prepare(
        `select s.*, coalesce(d.art_project_id, v.art_project_id) as art_project_id
         from prompt_suggestions s
         left join prompt_drafts d on d.id = s.base_draft_id
         left join prompt_versions v on v.id = s.base_version_id
         where s.agent_run_id = ?`
      )
      .get(agentRunId) as PromptSuggestionRow | undefined
    if (!row) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'promptSuggestion' })
    const stored = this.parseStoredOutput(row)
    return {
      id: row.id,
      artProjectId: row.art_project_id,
      agentRunId: row.agent_run_id,
      baseKind: row.base_kind,
      baseVersionId: row.base_version_id,
      baseDraftId: row.base_draft_id,
      baseDraftRevision: row.base_draft_revision,
      baseDraftRowVersion: row.base_draft_row_version,
      baseContentHash: row.base_content_hash,
      operations: stored.operations,
      warnings: stored.warnings,
      intent: row.intent,
      status: row.status,
      acceptedDraftId: row.accepted_draft_id,
      acceptedDraftRevision: row.accepted_draft_revision,
      createdAt: row.created_at,
      resolvedAt: row.resolved_at
    }
  }

  private markStale(suggestionId: string, ids: RequestIds): never {
    const now = this.deps.clock.now()
    withEvents(this.deps.db, this.deps.events, (events) => {
      const row = this.get(suggestionId)
      if (row.status !== 'proposed') {
        throw new AppError('PROMPT_SUGGESTION_RESOLVED', { status: row.status })
      }
      const changed = this.deps.db
        .prepare(
          `update prompt_suggestions set status = 'stale', resolved_at = ? where id = ? and status = 'proposed'`
        )
        .run(now, suggestionId)
      if (changed.changes !== 1) {
        throw new AppError('PROMPT_SUGGESTION_RESOLVED', { status: 'stale' })
      }
      this.deps.audit.append({
        actor: { kind: 'local-user' },
        action: 'prompt.suggestion.stale',
        targetType: 'prompt_suggestion',
        targetId: suggestionId,
        outcome: 'failed',
        requestId: ids.requestId,
        traceId: ids.traceId,
        metadata: {}
      })
      events.append({
        type: 'prompt.suggestion.stale',
        scopeKind: 'project',
        scopeId: row.artProjectId,
        payload: { suggestionId }
      })
    })
    const row = this.get(suggestionId)
    throw new AppError('PROMPT_BASE_STALE', {
      expectedHash: row.baseContentHash,
      actualHash: this.currentHash(row)
    })
  }

  private requireRow(suggestionId: string): PromptSuggestionDto {
    const row = this.deps.db
      .prepare(
        `select s.*, coalesce(d.art_project_id, v.art_project_id) as art_project_id
         from prompt_suggestions s
         left join prompt_drafts d on d.id = s.base_draft_id
         left join prompt_versions v on v.id = s.base_version_id
         where s.id = ?`
      )
      .get(suggestionId) as PromptSuggestionRow | undefined
    if (!row) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'promptSuggestion' })
    const stored = this.parseStoredOutput(row)
    return {
      id: row.id,
      artProjectId: row.art_project_id,
      agentRunId: row.agent_run_id,
      baseKind: row.base_kind,
      baseVersionId: row.base_version_id,
      baseDraftId: row.base_draft_id,
      baseDraftRevision: row.base_draft_revision,
      baseDraftRowVersion: row.base_draft_row_version,
      baseContentHash: row.base_content_hash,
      operations: stored.operations,
      warnings: stored.warnings,
      intent: row.intent,
      status: row.status,
      acceptedDraftId: row.accepted_draft_id,
      acceptedDraftRevision: row.accepted_draft_revision,
      createdAt: row.created_at,
      resolvedAt: row.resolved_at
    }
  }

  private currentHash(row: PromptSuggestionDto): string {
    if (row.baseKind === 'prompt_version') {
      return this.requireVersion(row.baseVersionId!).contentHash
    }
    const draft = this.deps.drafts.getActiveRow(row.artProjectId)
    return draft && draft.id === row.baseDraftId ? draft.content_hash : '0'.repeat(64)
  }

  private requireVersion(versionId: string): PromptVersionDto {
    try {
      return this.deps.versions.requireById(versionId)
    } catch (error) {
      if (error instanceof AppError) throw error
      throw new AppError('SYS_INTERNAL', {})
    }
  }

  private parseStoredState(raw: string): PromptSpecV2 {
    try {
      return normalizeLegacyFullPrompt(promptSpecSchema.parse(JSON.parse(raw)))
    } catch {
      throw new AppError('SYS_INTERNAL', {})
    }
  }

  private parseStoredOutput(row: PromptSuggestionRow): PromptSuggestionOutput {
    try {
      return promptSuggestionOutputSchema.parse({
        operations: JSON.parse(row.operations_json),
        warnings: JSON.parse(row.warnings_json)
      })
    } catch {
      throw new AppError('SYS_INTERNAL', {})
    }
  }
}
