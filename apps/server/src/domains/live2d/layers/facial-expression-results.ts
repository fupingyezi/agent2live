import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import type {
  FacialExpressionPlan,
  FacialExpressionResultMaterialSource,
  FacialExpressionResultStage,
  FacialExpressionResultStatus,
  Live2DFacialExpressionResultDto
} from '@agent2live/contracts'
import type { Clock } from '../../../platform/services/clock'

const RESULT_COLUMNS = `id, agent_run_id, document_id, action_key, label, scope, required, item_order,
  plan_version, source, status, stage, reason, retryable, candidate_id, material_source,
  evidence_json, dependency_fingerprint, created_at, updated_at`

interface ResultRow {
  id: string
  agent_run_id: string
  document_id: string
  action_key: string
  label: string
  scope: Live2DFacialExpressionResultDto['scope']
  required: number
  item_order: number
  plan_version: string
  source: Live2DFacialExpressionResultDto['source']
  status: FacialExpressionResultStatus
  stage: FacialExpressionResultStage
  reason: string | null
  retryable: number
  candidate_id: string | null
  material_source: FacialExpressionResultMaterialSource
  evidence_json: string
  dependency_fingerprint: string
  created_at: number
  updated_at: number
}

export interface InitializeFacialResultsInput {
  agentRunId: string
  documentId: string
  plan: FacialExpressionPlan
  dependencyFingerprint: string
}

export interface RecordFacialResultInput {
  agentRunId: string
  actionKey: string
  status: FacialExpressionResultStatus
  stage: FacialExpressionResultStage
  reason?: string | null
  retryable?: boolean
  candidateId?: string | null
  materialSource?: FacialExpressionResultMaterialSource
  evidence?: Record<string, unknown>
  dependencyFingerprint?: string
}

export interface FacialResultTerminalInput {
  stage: FacialExpressionResultStage
  reason: string
  status?: FacialExpressionResultStatus
  retryable?: boolean
}

function initialResult(
  actionKey: string,
  progress: FacialExpressionPlan['items'][number]['progress'],
  reason: string | null,
  skipReason: string | null
): {
  status: FacialExpressionResultStatus
  stage: FacialExpressionResultStage
  reason: string | null
  retryable: boolean
  materialSource: FacialExpressionResultMaterialSource
} {
  if (progress === 'present') {
    return {
      status: 'present',
      stage: 'completed',
      reason: reason ?? null,
      retryable: false,
      materialSource: actionKey === 'default' ? 'base' : 'base'
    }
  }
  if (progress === 'skipped') {
    return {
      status: 'skipped',
      stage: 'completed',
      reason: skipReason,
      retryable: false,
      materialSource: 'none'
    }
  }
  if (progress === 'needs_repair') {
    return {
      status: 'needs_repair',
      stage: 'validation',
      reason: reason ?? null,
      retryable: true,
      materialSource: 'none'
    }
  }
  if (progress === 'needs_confirmation') {
    return {
      status: 'needs_confirmation',
      stage: 'validation',
      reason: reason ?? null,
      retryable: true,
      materialSource: 'none'
    }
  }
  return { status: 'pending', stage: 'planning', reason, retryable: false, materialSource: 'none' }
}

function parseEvidence(json: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(json)
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function toDto(row: ResultRow): Live2DFacialExpressionResultDto {
  return {
    id: row.id,
    agentRunId: row.agent_run_id,
    documentId: row.document_id,
    actionKey: row.action_key,
    label: row.label,
    scope: row.scope,
    required: row.required === 1,
    order: row.item_order,
    planVersion: row.plan_version,
    source: row.source,
    status: row.status,
    stage: row.stage,
    reason: row.reason,
    retryable: row.retryable === 1,
    candidateId: row.candidate_id,
    materialSource: row.material_source,
    evidence: parseEvidence(row.evidence_json),
    dependencyFingerprint: row.dependency_fingerprint,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  }
}

/** 脸部表情运行的逐项结果：启动时初始化全部动作项，收尾与重启对账按动作键补记。 */
export class FacialExpressionResultService {
  constructor(private readonly deps: { db: Database.Database; clock: Clock }) {}

  initializeRunResults(input: InitializeFacialResultsInput): void {
    const now = this.deps.clock.now()
    const insert = this.deps.db.prepare(
      `insert or ignore into live2d_facial_expression_results
       (id, agent_run_id, document_id, action_key, label, scope, required, item_order, plan_version,
        source, status, stage, reason, retryable, candidate_id, material_source, evidence_json,
        dependency_fingerprint, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, null, ?, '{}', ?, ?, ?)`
    )
    for (const [index, item] of input.plan.items.entries()) {
      const initial = initialResult(item.actionKey, item.progress, item.reason, item.skipReason)
      insert.run(
        `l2dfr_${randomUUID().replace(/-/g, '')}`,
        input.agentRunId,
        input.documentId,
        item.actionKey,
        item.label,
        item.scope,
        item.required ? 1 : 0,
        index,
        input.plan.planVersion,
        item.source,
        initial.status,
        initial.stage,
        initial.reason,
        initial.retryable ? 1 : 0,
        initial.materialSource,
        input.dependencyFingerprint,
        now,
        now
      )
    }
  }

  listForDocument(
    documentId: string,
    filter: { agentRunId?: string | undefined } = {}
  ): Live2DFacialExpressionResultDto[] {
    const conditions = ['document_id = ?']
    const params: string[] = [documentId]
    if (filter.agentRunId !== undefined) {
      conditions.push('agent_run_id = ?')
      params.push(filter.agentRunId)
    }
    const rows = this.deps.db
      .prepare(
        `select ${RESULT_COLUMNS} from live2d_facial_expression_results
         where ${conditions.join(' and ')}
         order by created_at desc, item_order asc`
      )
      .all(...params) as ResultRow[]
    return rows.map(toDto)
  }

  listForRun(agentRunId: string): Live2DFacialExpressionResultDto[] {
    const rows = this.deps.db
      .prepare(
        `select ${RESULT_COLUMNS} from live2d_facial_expression_results
         where agent_run_id = ? order by item_order asc`
      )
      .all(agentRunId) as ResultRow[]
    return rows.map(toDto)
  }

  findByRunAndAction(agentRunId: string, actionKey: string): Live2DFacialExpressionResultDto | null {
    const row = this.deps.db
      .prepare(
        `select ${RESULT_COLUMNS} from live2d_facial_expression_results
         where agent_run_id = ? and action_key = ?`
      )
      .get(agentRunId, actionKey) as ResultRow | undefined
    return row === undefined ? null : toDto(row)
  }

  recordResult(input: RecordFacialResultInput): void {
    const now = this.deps.clock.now()
    this.deps.db
      .prepare(
        `update live2d_facial_expression_results
         set status = ?, stage = ?, reason = ?, retryable = ?,
             candidate_id = coalesce(?, candidate_id),
             material_source = coalesce(?, material_source),
             evidence_json = coalesce(?, evidence_json),
             dependency_fingerprint = coalesce(?, dependency_fingerprint),
             updated_at = ?
         where agent_run_id = ? and action_key = ?`
      )
      .run(
        input.status,
        input.stage,
        input.reason === undefined ? null : input.reason,
        input.retryable === true ? 1 : 0,
        input.candidateId === undefined ? null : input.candidateId,
        input.materialSource === undefined ? null : input.materialSource,
        input.evidence === undefined ? null : JSON.stringify(input.evidence),
        input.dependencyFingerprint === undefined ? null : input.dependencyFingerprint,
        now,
        input.agentRunId,
        input.actionKey
      )
  }

  /** 运行失败或取消后，仍未产出结论的项统一收尾为可重试失败。 */
  markRunTerminal(agentRunId: string, input: FacialResultTerminalInput): number {
    const now = this.deps.clock.now()
    const changed = this.deps.db
      .prepare(
        `update live2d_facial_expression_results
         set status = ?, stage = ?, reason = ?, retryable = ?, updated_at = ?
         where agent_run_id = ? and status in ('pending', 'running')`
      )
      .run(
        input.status ?? 'failed',
        input.stage,
        input.reason.slice(0, 500),
        input.retryable === false ? 0 : 1,
        now,
        agentRunId
      )
    return changed.changes
  }

  pendingRunsForTerminalReconcile(limit: number): string[] {
    const rows = this.deps.db
      .prepare(
        `select distinct r.agent_run_id as agentRunId
         from live2d_facial_expression_results r
         join agent_runs a on a.id = r.agent_run_id
         where r.status in ('pending', 'running')
           and a.status in ('completed', 'failed', 'cancelled', 'unknown_outcome')
         limit ?`
      )
      .all(limit) as Array<{ agentRunId: string }>
    return rows.map((row) => row.agentRunId)
  }
}
