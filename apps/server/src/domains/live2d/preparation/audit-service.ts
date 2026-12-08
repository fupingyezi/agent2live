import type Database from 'better-sqlite3'
import {
  hashCanonical,
  isId,
  isTerminalRunStatus,
  newId,
  suitabilityReportSchema,
  targetRequirementsSchema,
  type DecisionLive2DAuditInput,
  type Live2DAuditDecision,
  type Live2DAuditDto,
  type Live2DAuditStatus,
  type Live2DDocumentDto,
  type StartLive2DAuditInput,
  type SuitabilityCheck,
  type SuitabilityCheckId,
  type SuitabilityOverall,
  type SuitabilityReport,
  type TargetRequirements
} from '@agent2live/contracts'
import type { AgentHarness, AgentRunRecord } from '@agent2live/agent-runtime'
import {
  LIVE2D_PREPARATION_AUDIT_MODEL_ID,
  LIVE2D_PREPARATION_AUDIT_PROPOSAL_SCHEMA,
  LIVE2D_PREPARATION_AUDIT_SCRIPT_ID,
  LIVE2D_PREPARATION_DEFINITION_VERSION,
  live2dPreparationAuditModelDefinition,
  live2dPreparationAuditScriptDefinition
} from './agent-definitions'
import { LIVE2D_DOCUMENT_AGENT_SCOPE } from '../scope'
import { scriptAuditResultSchema } from './agent-tools'
import { AppError } from '../../../platform/errors'
import type { EventStore } from '../../../platform/events/store'
import type { AssetService } from '../../../platform/services/assets'
import type { AuditService } from '../../../platform/services/audit'
import type { Clock } from '../../../platform/services/clock'
import { withEvents, type EventBuffer } from '../../../platform/services/events-buffer'
import type { ProviderConnectionService } from '../../provider'
import type { RequestIds } from '../../../platform/services/request-ids'
import type { Live2DDocumentService } from '../documents'
import type { Live2DProjectService } from '../projects'
import { mergeAudit, visionInputFromAgentRun } from './merge'
import { watchAgentRunUntilTerminal } from '../../../application/agent/watch'

/** 确定性检查的宿主实现；最终报告始终在这里重新装配，审计运行只提供证据。 */
export type DeterministicAudit = (input: {
  assetBytes: Buffer
  target: TargetRequirements
}) => Promise<{ checks: SuitabilityCheck[] }>

export interface Live2DPreparationServiceDeps {
  db: Database.Database
  clock: Clock
  audit: AuditService
  events: EventStore
  documents: Live2DDocumentService
  projects: Live2DProjectService
  assets: Pick<AssetService, 'getAsset' | 'openContent'>
  connections: Pick<ProviderConnectionService, 'resolveModel'>
  agent: Pick<AgentHarness, 'createRun' | 'getRun'>
  runScriptAudit: DeterministicAudit
}

interface AuditRow {
  id: string
  live2d_project_version_id: string
  agent_run_id: string
  subject_asset_id: string
  input_hash: string
  status: Live2DAuditStatus
  overall: SuitabilityOverall
  report_json: string | null
  created_at: number
  finished_at: number | null
}

interface DecisionRow {
  id: string
  audit_id: string
  decision: Live2DAuditDecision
  check_id: SuitabilityCheckId
  reason: string
  created_at: number
}

interface AgentRunSnapshotRow {
  definition_id: string
  provider_connection_id: string | null
  provider_model_id: string | null
}

interface AgentRunKeyRow extends AgentRunSnapshotRow {
  id: string
  definition_version: string
  scope_kind: string
  scope_id: string
  input_hash: string
}

interface AuditEventFields {
  live2dProjectId: string
  versionId: string
  auditId: string
  agentRunId: string
  subjectAssetId: string
  inputHash: string
  status: Live2DAuditStatus
  overall: SuitabilityOverall
  checkCount: number
  blockerCount: number
  warningCount: number
  needUserCount: number
  /** 视觉运行失败时的降级原因；纯脚本审计为 null。 */
  visionFailure: string | null
}

const AUDIT_COLUMNS = `id, live2d_project_version_id, agent_run_id, subject_asset_id, input_hash,
  status, overall, report_json, created_at, finished_at`

const DECISION_COLUMNS = `id, audit_id, decision, check_id, reason, created_at`

/** 定义墙钟之外再留一段收尾余量，避免恰好卡在限制边缘的运行永远停在 running。 */
const FINALIZE_GRACE_MS = 30_000

const ACTIVE_STATUSES: ReadonlySet<Live2DAuditStatus> = new Set(['queued', 'running'])

const OPEN_CHECK_STATUSES: ReadonlySet<string> = new Set(['warning', 'blocker', 'needs_user'])

const WALL_LIMITS: ReadonlyMap<string, number> = new Map([
  [live2dPreparationAuditScriptDefinition.id, live2dPreparationAuditScriptDefinition.limits.maxWallTimeMs],
  [live2dPreparationAuditModelDefinition.id, live2dPreparationAuditModelDefinition.limits.maxWallTimeMs]
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function failureCode(error: unknown): string {
  if (isRecord(error)) {
    const code = error.code
    if (typeof code === 'string' && code.length > 0) return code.slice(0, 64)
  }
  return error instanceof Error ? error.name : 'UNKNOWN'
}

/** 运行存储已经按幂等键收敛了重复创建；请求层只需要把冲突映射回稳定的领域错误。 */
function mapCreateRunError(error: unknown): never {
  if (isRecord(error) && error.code === 'IDEMPOTENCY_KEY_REUSED') {
    throw new AppError('IDEMPOTENCY_KEY_REUSED', { scope: 'live2dAudit' })
  }
  throw error
}

function isAgentRunUniqueViolation(error: unknown): boolean {
  if (!isRecord(error)) return false
  const message = error.message
  return (
    error.code === 'SQLITE_CONSTRAINT_UNIQUE' &&
    typeof message === 'string' &&
    message.includes('live2d_suitability_audits.agent_run_id')
  )
}

/** 外部资产 id 只按作用域允许清单校验；资产本身是否可用由资产服务统一报错。 */
function stateAssetId(state: Record<string, unknown>, key: string): string | null {
  const value = state[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}

function sameTarget(left: unknown, right: TargetRequirements): boolean {
  const parsed = targetRequirementsSchema.safeParse(left)
  return parsed.success && hashCanonical(parsed.data) === hashCanonical(right)
}

function parseReportJson(json: string): SuitabilityReport {
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch {
    throw new AppError('SYS_INTERNAL', { reason: 'audit report is not valid JSON' })
  }
  return suitabilityReportSchema.parse(value)
}

function targetOfContext(context: unknown): TargetRequirements | null {
  if (!isRecord(context)) return null
  const parsed = targetRequirementsSchema.safeParse(context.target)
  return parsed.success ? parsed.data : null
}

/**
 * 决策按决策类型归组：每种类型只暴露一个条目，检查保持首次写入顺序，
 * 条目 id 与理由取自该类型最早写入的记录。
 */
function groupDecisions(rows: readonly DecisionRow[]): Live2DAuditDto['decisions'] {
  const groups = new Map<
    Live2DAuditDecision,
    { id: string; checkIds: SuitabilityCheckId[]; seen: Set<SuitabilityCheckId>; reason: string }
  >()
  for (const row of rows) {
    const group = groups.get(row.decision) ?? {
      id: row.id,
      checkIds: [],
      seen: new Set(),
      reason: row.reason
    }
    if (!group.seen.has(row.check_id)) {
      group.seen.add(row.check_id)
      group.checkIds.push(row.check_id)
    }
    groups.set(row.decision, group)
  }
  return [...groups.entries()].map(([decision, group]) => ({
    id: group.id,
    decision,
    checkIds: group.checkIds,
    reason: group.reason
  }))
}

function statusCounts(report: SuitabilityReport): {
  blockerCount: number
  warningCount: number
  needUserCount: number
} {
  return {
    blockerCount: report.checks.filter((check) => check.status === 'blocker').length,
    warningCount: report.checks.filter((check) => check.status === 'warning').length,
    needUserCount: report.checks.filter((check) => check.status === 'needs_user').length
  }
}

/**
 * 准备阶段的审计生命周期：请求只创建共享运行并落本地审计行，终端状态由宿主收尾。
 * 收尾保留原始报告，过期只影响状态；文档上的当前审计指针是元数据写入，不进入编辑历史。
 */
export class Live2DPreparationService {
  constructor(private readonly deps: Live2DPreparationServiceDeps) {}

  async startAudit(
    projectVersionId: string,
    input: StartLive2DAuditInput,
    idempotencyKey: string,
    ids: RequestIds
  ): Promise<{ auditId: string; agentRunId: string }> {
    const version = this.deps.projects.getVersion(projectVersionId)
    const document = this.preparationDocument(projectVersionId)
    const asset = this.requireSubjectAsset(input.subjectAssetId)
    this.requireAllowedSubject(document, input.subjectAssetId)
    const vision = this.requireVisionSelection(projectVersionId, input)
    const inputHash = hashCanonical({
      subjectAssetId: input.subjectAssetId,
      subjectSha256: asset.sha256,
      target: input.target,
      vision
    })
    const context: Record<string, unknown> = {
      projectVersionId,
      documentId: document.id,
      documentKind: 'preparation',
      subjectAssetId: input.subjectAssetId,
      target: input.target
    }
    const definitionId =
      vision === null ? LIVE2D_PREPARATION_AUDIT_SCRIPT_ID : LIVE2D_PREPARATION_AUDIT_MODEL_ID
    const scope = { kind: LIVE2D_DOCUMENT_AGENT_SCOPE, id: document.id }
    const runKey = `live2d.audit:${hashCanonical({ projectVersionId, idempotencyKey }).slice(0, 64)}`
    let runId: string
    let runDefinitionId: string
    const existingRun = this.findRunByIdempotencyKey(runKey)
    if (existingRun !== null) {
      // 重放先按运行职责核对请求：一致的键直接复用，不一致的键在文档写入前就拒绝。
      this.requireSameRunRequest(existingRun, {
        definitionId,
        definitionVersion: LIVE2D_PREPARATION_DEFINITION_VERSION,
        scope,
        context,
        provider: vision
      })
      const existingAudit = this.findAuditByAgentRunId(existingRun.id)
      if (existingAudit !== null) return { auditId: existingAudit.id, agentRunId: existingRun.id }
      runId = existingRun.id
      runDefinitionId = existingRun.definition_id
    } else {
      this.persistAuditInput(document, input, ids)
      let run: AgentRunRecord
      try {
        run = await this.deps.agent.createRun({
          definitionId,
          definitionVersion: LIVE2D_PREPARATION_DEFINITION_VERSION,
          scope,
          context,
          provider: vision,
          idempotencyKey: runKey
        })
      } catch (error) {
        mapCreateRunError(error)
      }
      const existing = this.findAuditByAgentRunId(run.id)
      if (existing) return { auditId: existing.id, agentRunId: run.id }
      runId = run.id
      runDefinitionId = run.definitionId
    }

    const auditId = newId('live2dAudit')
    const now = this.deps.clock.now()
    try {
      withEvents(this.deps.db, this.deps.events, (events) => {
        this.deps.db
          .prepare(
            `insert into live2d_suitability_audits
             (id, live2d_project_version_id, agent_run_id, subject_asset_id, input_hash, status,
              overall, report_json, created_at, finished_at)
             values (?, ?, ?, ?, ?, 'queued', 'incomplete', null, ?, null)`
          )
          .run(auditId, projectVersionId, runId, input.subjectAssetId, inputHash, now)
        this.deps.audit.append({
          actor: { kind: 'local-user' },
          action: 'live2d_audit.started',
          targetType: 'live2d_suitability_audit',
          targetId: auditId,
          outcome: 'success',
          requestId: ids.requestId,
          traceId: ids.traceId,
          metadata: {
            live2dProjectVersionId: projectVersionId,
            agentRunId: runId,
            subjectAssetId: input.subjectAssetId,
            inputHash,
            vision: vision !== null,
            visionConnectionId: vision?.connectionId ?? null,
            visionModelId: vision?.modelId ?? null,
            visionConsent: vision !== null,
            definitionId: runDefinitionId
          }
        })
        events.append({
          type: 'live2d.audit.started',
          scopeKind: 'project',
          scopeId: version.live2dProjectId,
          payload: {
            auditId,
            agentRunId: runId,
            versionId: projectVersionId,
            live2dProjectId: version.live2dProjectId,
            subjectAssetId: input.subjectAssetId,
            inputHash,
            vision: vision !== null,
            visionConnectionId: vision?.connectionId ?? null,
            visionModelId: vision?.modelId ?? null,
            visionConsent: vision !== null
          },
          requestId: ids.requestId,
          traceId: ids.traceId
        })
      })
    } catch (error) {
      if (!isAgentRunUniqueViolation(error)) throw error
      const concurrent = this.findAuditByAgentRunId(runId)
      if (!concurrent) throw error
      return { auditId: concurrent.id, agentRunId: concurrent.agent_run_id }
    }

    void this.finalize(auditId).catch((error: unknown) => {
      console.error('live2d audit finalize failed', { auditId, code: failureCode(error) })
    })
    return { auditId, agentRunId: runId }
  }

  getAudit(projectVersionId: string, auditId: string): Live2DAuditDto {
    this.deps.projects.getVersion(projectVersionId)
    return this.toAuditDto(this.requireAuditForVersion(projectVersionId, auditId))
  }

  listAudits(projectVersionId: string): Live2DAuditDto[] {
    this.deps.projects.getVersion(projectVersionId)
    const rows = this.deps.db
      .prepare(
        `select ${AUDIT_COLUMNS}
         from live2d_suitability_audits
         where live2d_project_version_id = ?
         order by created_at desc, id desc`
      )
      .all(projectVersionId) as AuditRow[]
    if (rows.length === 0) return []
    const decisions = this.deps.db
      .prepare(
        `select ${DECISION_COLUMNS}
         from live2d_audit_decisions
         where audit_id in (select id from live2d_suitability_audits where live2d_project_version_id = ?)
         order by rowid asc`
      )
      .all(projectVersionId) as DecisionRow[]
    const byAudit = new Map<string, DecisionRow[]>()
    for (const decision of decisions) {
      const list = byAudit.get(decision.audit_id) ?? []
      list.push(decision)
      byAudit.set(decision.audit_id, list)
    }
    return rows.map((row) => this.toAuditDto(row, byAudit.get(row.id) ?? []))
  }

  decide(
    projectVersionId: string,
    auditId: string,
    input: DecisionLive2DAuditInput,
    ids: RequestIds
  ): Live2DAuditDto {
    this.deps.projects.getVersion(projectVersionId)
    const row = this.requireAuditForVersion(projectVersionId, auditId)
    if (row.status === 'stale') throw this.staleError(row)
    if (row.status !== 'preview_ready') {
      throw new AppError('REQUEST_INVALID', {
        reason: `audit status ${row.status} cannot accept decisions`
      })
    }
    const report = this.requireReport(row)
    const byId = new Map(report.checks.map((check) => [check.id, check]))
    const open = input.checkIds.filter((checkId) => {
      const check = byId.get(checkId)
      return check !== undefined && OPEN_CHECK_STATUSES.has(check.status)
    })
    if (open.length !== input.checkIds.length) {
      const closed = input.checkIds.filter((checkId) => !open.includes(checkId))
      throw new AppError('REQUEST_INVALID', {
        reason: `checks are not open for decisions: ${closed.join(', ')}`.slice(0, 200)
      })
    }
    // 警告只能被确认，阻塞与待补充只能被接受风险；类型不匹配会掩盖用户真实意图。
    const mismatched = input.checkIds.filter((checkId) => {
      const status = byId.get(checkId)?.status
      return (status === 'warning') !== (input.decision === 'acknowledge_warnings')
    })
    if (mismatched.length > 0) {
      throw new AppError('REQUEST_INVALID', {
        reason: `decision ${input.decision} does not match check status: ${mismatched.join(', ')}`.slice(
          0,
          200
        )
      })
    }
    const reason = input.reason.trim()
    if (reason.length === 0 || reason.length > 1000) {
      throw new AppError('REQUEST_INVALID', { reason: 'decision reason must be 1..1000 characters' })
    }
    const now = this.deps.clock.now()
    withEvents(this.deps.db, this.deps.events, (events) => {
      const insert = this.deps.db.prepare(
        `insert or ignore into live2d_audit_decisions
         (id, audit_id, decision, check_id, reason, created_at)
         values (?, ?, ?, ?, ?, ?)`
      )
      let inserted = 0
      for (const checkId of input.checkIds) {
        const result = insert.run(newId('live2dAuditDecision'), row.id, input.decision, checkId, reason, now)
        inserted += result.changes
      }
      if (inserted === 0) return
      this.recordDecisionEvent(row, input.decision, inserted, ids, events)
    })
    return this.toAuditDto(this.requireAuditRow(row.id))
  }

  markReady(
    projectVersionId: string,
    expectedDocumentRowVersion: number,
    auditId: string,
    ids: RequestIds
  ): Live2DDocumentDto {
    const version = this.deps.projects.getVersion(projectVersionId)
    if (version.stage !== 'preparation' && version.stage !== 'layers') {
      throw new AppError('REQUEST_INVALID', {
        reason: `preparation cannot complete from stage ${version.stage}`
      })
    }
    const row = this.requireAuditForVersion(projectVersionId, auditId)
    if (row.status === 'stale') throw this.staleError(row)
    if (row.status !== 'preview_ready') {
      throw new AppError('REQUEST_INVALID', {
        reason: `audit status ${row.status} is not preview_ready`
      })
    }
    const currentInputHash = this.currentInputHash(row)
    if (currentInputHash !== row.input_hash) {
      this.markAuditStale(row, ids)
      throw this.staleError(row, currentInputHash)
    }
    const report = this.requireReport(row)
    const decisions = this.decisionRows(row.id)
    const pending = this.pendingDecisionIds(report, decisions)
    if (pending.length > 0) {
      throw new AppError('LIVE2D_AUDIT_INCOMPLETE', {
        auditId: row.id,
        pendingCheckIds: pending
      })
    }
    const decidedChecks = report.checks.filter((check) => OPEN_CHECK_STATUSES.has(check.status)).length

    const document = this.preparationDocument(projectVersionId)
    if (document.rowVersion !== expectedDocumentRowVersion) {
      throw new AppError('ROW_VERSION_CONFLICT', {
        expected: expectedDocumentRowVersion,
        actual: document.rowVersion
      })
    }
    // 完成准备必须绑定到将要进入分层的那张图：审计主体即用户即将接受的图，
    // 或者用户显式声明直接使用来源立绘，二者之外不能越过审计语义。
    const layerReadyArt = stateAssetId(document.state, 'layerReadyArtAssetId')
    const useSourceDirectly = document.state.useSourceDirectly === true
    if (!useSourceDirectly && (layerReadyArt === null || layerReadyArt !== row.subject_asset_id)) {
      throw new AppError('REQUEST_INVALID', {
        reason: 'preparation ready art must match the approved audit subject or set state.useSourceDirectly'
      })
    }
    // 重复提交且文档已是该审计的完成态时不再写操作或事件；阶段可能已推进，返回即保持幂等。
    const alreadyReady =
      version.stage === 'layers' && document.state.ready === true && document.state.auditId === row.id
    if (alreadyReady) return document

    // 文档、阶段、审计与事件共享一个提交边界，任一步失败都不会留下半完成状态。
    return withEvents(this.deps.db, this.deps.events, (events) => {
      const edited = this.deps.documents.applyEdit(
        document.id,
        {
          state: { ...document.state, ready: true, auditId: row.id },
          source: 'manual',
          editRunId: null
        },
        expectedDocumentRowVersion,
        ids,
        { events }
      )
      if (version.stage === 'preparation') {
        this.deps.projects.setStage(projectVersionId, 'layers', version.rowVersion, ids, events)
      }
      this.recordReadyEvent(
        row,
        report,
        document,
        edited,
        decidedChecks,
        version.live2dProjectId,
        ids,
        events
      )
      return edited
    })
  }

  /** 启动扫描补齐崩溃窗口：运行已终态但审计行仍在进行的，在这里收敛到报告或失败。 */
  async reconcile(): Promise<void> {
    const rows = this.deps.db
      .prepare(
        `select ${AUDIT_COLUMNS}
         from live2d_suitability_audits
         where status in ('queued','running')
         order by created_at asc`
      )
      .all() as AuditRow[]
    for (const row of rows) {
      try {
        const run = await this.deps.agent.getRun(row.agent_run_id)
        if (run === null) {
          this.failAudit(row, this.internalIds(), 'AGENT_RUN_NOT_FOUND')
          continue
        }
        if (isTerminalRunStatus(run.status)) {
          await this.settle(row, run, this.internalIds())
          continue
        }
        // 运行可能由上一进程留下且在扫描后才收敛；恢复轮询直到终态，审计行不会悬空。
        if (row.status === 'queued') this.markRunning(row.id)
        void this.finalize(row.id).catch((error: unknown) => {
          console.error('live2d audit reconcile finalize failed', {
            auditId: row.id,
            code: failureCode(error)
          })
        })
      } catch (error) {
        console.error('live2d audit reconcile failed', { auditId: row.id, code: failureCode(error) })
      }
    }
  }

  private async finalize(auditId: string): Promise<void> {
    const row = this.findAuditRow(auditId)
    if (row === null || !ACTIVE_STATUSES.has(row.status)) return
    const ids = this.internalIds()
    const initial = await this.deps.agent.getRun(row.agent_run_id)
    const maxWallTimeMs =
      initial === null
        ? live2dPreparationAuditScriptDefinition.limits.maxWallTimeMs
        : (WALL_LIMITS.get(initial.definitionId) ??
          live2dPreparationAuditScriptDefinition.limits.maxWallTimeMs)
    let markedRunning = false
    const waited = await watchAgentRunUntilTerminal({
      runId: row.agent_run_id,
      maxWallTimeMs,
      graceMs: FINALIZE_GRACE_MS,
      getRun: (id) => this.deps.agent.getRun(id),
      onPending: () => {
        if (!markedRunning && row.status === 'queued') {
          this.markRunning(row.id)
          markedRunning = true
        }
      }
    })
    if (waited.kind === 'missing') {
      this.failAudit(row, ids, 'AGENT_RUN_NOT_FOUND')
      return
    }
    if (waited.kind === 'deadline') {
      this.failAudit(row, ids, 'AUDIT_DEADLINE_EXCEEDED')
      return
    }
    await this.settle(row, waited.run, ids)
  }

  /** 终态运行先装配报告再一次性写入；视觉失败时降级为确定性报告而不是整审计失败。 */
  private async settle(row: AuditRow, run: AgentRunRecord, ids: RequestIds): Promise<void> {
    if (run.definitionId === LIVE2D_PREPARATION_AUDIT_MODEL_ID) {
      if (run.status !== 'completed') {
        await this.degradeVisionAudit(row, run, ids, (run.errorCode ?? run.status).slice(0, 200))
        return
      }
      try {
        const report = await this.buildVisionReport(row, run)
        this.storeReport(row, report, ids, null)
      } catch (error) {
        // 视觉输出不可用时仍保留确定性证据：语义检查回到待用户确认，决策与完成继续可用。
        await this.degradeVisionAudit(row, run, ids, failureCode(error))
      }
      return
    }
    if (run.status !== 'completed') {
      this.failAudit(row, ids, (run.errorCode ?? run.status).slice(0, 200))
      return
    }
    if (run.definitionId !== LIVE2D_PREPARATION_AUDIT_SCRIPT_ID) {
      this.failAudit(row, ids, 'AUDIT_DEFINITION_UNSUPPORTED')
      return
    }
    try {
      this.storeReport(row, this.buildScriptReport(row, run), ids, null)
    } catch (error) {
      this.failAudit(row, ids, failureCode(error))
    }
  }

  private async buildVisionReport(row: AuditRow, run: AgentRunRecord): Promise<SuitabilityReport> {
    const target = this.requireAuditTarget(run)
    const vision = visionInputFromAgentRun(run, run.id)
    const { bytes } = this.deps.assets.openContent(row.subject_asset_id)
    const script = await this.deps.runScriptAudit({ assetBytes: bytes, target })
    return mergeAudit({ script: { checks: script.checks }, vision: vision.observation, target })
  }

  private buildScriptReport(row: AuditRow, run: AgentRunRecord): SuitabilityReport {
    const target = this.requireAuditTarget(run)
    return mergeAudit({ script: { checks: parseScriptProposal(run) }, vision: null, target })
  }

  /**
   * 视觉证据缺失只影响语义检查：用同一主体与目标的确定性审计重新装配报告，
   * 原因写入审计事件，审计状态仍为 preview_ready，用户可以继续决策或完成准备。
   */
  private async degradeVisionAudit(
    row: AuditRow,
    run: AgentRunRecord,
    ids: RequestIds,
    reason: string
  ): Promise<void> {
    const target = targetOfContext(run.context)
    if (target === null) {
      this.failAudit(row, ids, reason)
      return
    }
    try {
      const { bytes } = this.deps.assets.openContent(row.subject_asset_id)
      const script = await this.deps.runScriptAudit({ assetBytes: bytes, target })
      const report = mergeAudit({ script: { checks: script.checks }, vision: null, target })
      this.storeReport(row, report, ids, reason.slice(0, 200))
    } catch (error) {
      this.failAudit(row, ids, failureCode(error))
    }
  }

  private requireAuditTarget(run: AgentRunRecord): TargetRequirements {
    const target = targetOfContext(run.context)
    if (target === null) {
      throw new AppError('LIVE2D_AUDIT_INVALID_OUTPUT', {
        agentRunId: run.id,
        reason: 'audit run context has no valid target'
      })
    }
    return target
  }

  private storeReport(
    row: AuditRow,
    report: SuitabilityReport,
    ids: RequestIds,
    visionFailure: string | null
  ): void {
    const currentInputHash = this.currentInputHash(row)
    const status: Live2DAuditStatus = currentInputHash === row.input_hash ? 'preview_ready' : 'stale'
    const now = this.deps.clock.now()
    withEvents(this.deps.db, this.deps.events, (events) => {
      const changed = this.deps.db
        .prepare(
          `update live2d_suitability_audits
           set status = ?, overall = ?, report_json = ?, finished_at = ?
           where id = ? and status in ('queued','running')`
        )
        .run(status, report.overall, JSON.stringify(report), now, row.id)
      if (changed.changes !== 1) return
      const settled: AuditRow = {
        ...row,
        status,
        overall: report.overall,
        report_json: JSON.stringify(report),
        finished_at: now
      }
      const ready = status === 'preview_ready'
      this.recordAuditEvent(
        settled,
        report,
        ids,
        ready ? 'live2d.audit.ready' : 'live2d.audit.stale',
        ready ? 'live2d_audit.ready' : 'live2d_audit.stale',
        visionFailure,
        events
      )
    })
  }

  private failAudit(row: AuditRow, ids: RequestIds, reason: string): void {
    const now = this.deps.clock.now()
    withEvents(this.deps.db, this.deps.events, (events) => {
      const changed = this.deps.db
        .prepare(
          `update live2d_suitability_audits
           set status = 'failed', overall = 'incomplete', finished_at = ?
           where id = ? and status in ('queued','running')`
        )
        .run(now, row.id)
      if (changed.changes !== 1) return
      this.recordLifecycleEvent(
        {
          versionId: row.live2d_project_version_id,
          auditId: row.id,
          agentRunId: row.agent_run_id,
          subjectAssetId: row.subject_asset_id,
          inputHash: row.input_hash,
          status: 'failed'
        },
        'live2d.audit.failed',
        'live2d_audit.failed',
        ids,
        events,
        reason.slice(0, 200)
      )
    })
  }

  private markRunning(auditId: string): void {
    this.deps.db
      .prepare(`update live2d_suitability_audits set status = 'running' where id = ? and status = 'queued'`)
      .run(auditId)
  }

  private markAuditStale(row: AuditRow, ids: RequestIds): void {
    withEvents(this.deps.db, this.deps.events, (events) => {
      const changed = this.deps.db
        .prepare(
          `update live2d_suitability_audits set status = 'stale' where id = ? and status = 'preview_ready'`
        )
        .run(row.id)
      if (changed.changes !== 1) return
      this.recordLifecycleEvent(
        {
          versionId: row.live2d_project_version_id,
          auditId: row.id,
          agentRunId: row.agent_run_id,
          subjectAssetId: row.subject_asset_id,
          inputHash: row.input_hash,
          status: 'stale'
        },
        'live2d.audit.stale',
        'live2d_audit.stale',
        ids,
        events,
        'INPUT_CHANGED'
      )
    })
  }

  /**
   * 当前输入 hash 与创建时完全同构：主体固定取审计行记录的那张图，
   * 目标取当前文档；显式主体或分层用立绘的后续变化不会把审计偷换成另一张图。
   */
  private currentInputHash(row: AuditRow): string | null {
    const run = this.agentRunSnapshot(row.agent_run_id)
    if (run === null) return null
    const vision = visionOfRunRow(run)
    let state: Record<string, unknown>
    try {
      state = this.preparationDocument(row.live2d_project_version_id).state
    } catch {
      return null
    }
    const target = targetRequirementsSchema.safeParse(state.target)
    if (!target.success) return null
    let subjectSha256: string
    try {
      subjectSha256 = this.deps.assets.getAsset(row.subject_asset_id).sha256
    } catch {
      return null
    }
    return hashCanonical({
      subjectAssetId: row.subject_asset_id,
      subjectSha256,
      target: target.data,
      vision
    })
  }

  private staleError(row: AuditRow, currentInputHash?: string | null): AppError {
    return new AppError('LIVE2D_AUDIT_STALE', {
      auditId: row.id,
      inputHash: row.input_hash,
      currentInputHash:
        currentInputHash ?? this.currentInputHash(row) ?? hashCanonical({ auditId: row.id, stale: true })
    })
  }

  private pendingDecisionIds(
    report: SuitabilityReport,
    decisions: readonly DecisionRow[]
  ): SuitabilityCheckId[] {
    const covered = new Set<string>()
    for (const decision of decisions) covered.add(`${decision.decision}:${decision.check_id}`)
    return report.checks
      .filter((check) => {
        if (check.status === 'warning') return !covered.has(`acknowledge_warnings:${check.id}`)
        if (check.status === 'blocker' || check.status === 'needs_user') {
          return !covered.has(`accept_risk:${check.id}`)
        }
        return false
      })
      .map((check) => check.id)
  }

  private recordDecisionEvent(
    row: AuditRow,
    decision: Live2DAuditDecision,
    checkCount: number,
    ids: RequestIds,
    events: EventBuffer
  ): void {
    const live2dProjectId = this.live2dProjectIdOf(row.live2d_project_version_id)
    this.deps.audit.append({
      actor: { kind: 'local-user' },
      action: 'live2d_audit.decided',
      targetType: 'live2d_suitability_audit',
      targetId: row.id,
      outcome: 'success',
      requestId: ids.requestId,
      traceId: ids.traceId,
      metadata: {
        live2dProjectVersionId: row.live2d_project_version_id,
        decision,
        checkCount
      }
    })
    events.append({
      type: 'live2d.audit.decided',
      scopeKind: 'project',
      scopeId: live2dProjectId,
      payload: {
        auditId: row.id,
        versionId: row.live2d_project_version_id,
        live2dProjectId,
        decision,
        checkCount
      },
      requestId: ids.requestId,
      traceId: ids.traceId
    })
  }

  private recordReadyEvent(
    row: AuditRow,
    report: SuitabilityReport,
    document: Live2DDocumentDto,
    updated: Live2DDocumentDto,
    decisionCount: number,
    live2dProjectId: string,
    ids: RequestIds,
    events: EventBuffer
  ): void {
    this.deps.audit.append({
      actor: { kind: 'local-user' },
      action: 'live2d_preparation.ready',
      targetType: 'live2d_document',
      targetId: document.id,
      outcome: 'success',
      requestId: ids.requestId,
      traceId: ids.traceId,
      beforeHash: document.contentHash,
      afterHash: updated.contentHash,
      metadata: {
        live2dProjectVersionId: row.live2d_project_version_id,
        auditId: row.id,
        overall: report.overall,
        decisionCount,
        rowVersion: updated.rowVersion
      }
    })
    events.append({
      type: 'live2d.preparation.ready',
      scopeKind: 'project',
      scopeId: live2dProjectId,
      payload: {
        live2dProjectId,
        versionId: row.live2d_project_version_id,
        documentId: document.id,
        auditId: row.id,
        overall: report.overall,
        decisionCount,
        contentHash: updated.contentHash,
        rowVersion: updated.rowVersion
      },
      requestId: ids.requestId,
      traceId: ids.traceId
    })
  }

  private recordAuditEvent(
    row: AuditRow,
    report: SuitabilityReport,
    ids: RequestIds,
    eventType: string,
    action: string,
    visionFailure: string | null,
    events: EventBuffer
  ): void {
    const live2dProjectId = this.live2dProjectIdOf(row.live2d_project_version_id)
    const counts = statusCounts(report)
    const fields: AuditEventFields = {
      live2dProjectId,
      versionId: row.live2d_project_version_id,
      auditId: row.id,
      agentRunId: row.agent_run_id,
      subjectAssetId: row.subject_asset_id,
      inputHash: row.input_hash,
      status: row.status,
      overall: report.overall,
      checkCount: report.checks.length,
      visionFailure,
      ...counts
    }
    this.deps.audit.append({
      actor: { kind: 'local-user' },
      action,
      targetType: 'live2d_suitability_audit',
      targetId: row.id,
      outcome: 'success',
      requestId: ids.requestId,
      traceId: ids.traceId,
      metadata: {
        live2dProjectVersionId: fields.versionId,
        agentRunId: fields.agentRunId,
        inputHash: fields.inputHash,
        status: fields.status,
        overall: fields.overall,
        checkCount: fields.checkCount,
        blockerCount: fields.blockerCount,
        warningCount: fields.warningCount,
        needUserCount: fields.needUserCount,
        visionFailure: fields.visionFailure
      }
    })
    events.append({
      type: eventType,
      scopeKind: 'project',
      scopeId: live2dProjectId,
      payload: fields,
      requestId: ids.requestId,
      traceId: ids.traceId
    })
  }

  private recordLifecycleEvent(
    input: {
      versionId: string
      auditId: string
      agentRunId: string
      subjectAssetId: string
      inputHash: string
      status: Live2DAuditStatus
    },
    eventType: string,
    action: string,
    ids: RequestIds,
    events: EventBuffer,
    reason: string | null = null
  ): void {
    const live2dProjectId = this.live2dProjectIdOf(input.versionId)
    this.deps.audit.append({
      actor: { kind: 'local-user' },
      action,
      targetType: 'live2d_suitability_audit',
      targetId: input.auditId,
      outcome: 'success',
      requestId: ids.requestId,
      traceId: ids.traceId,
      metadata: {
        live2dProjectVersionId: input.versionId,
        agentRunId: input.agentRunId,
        inputHash: input.inputHash,
        status: input.status,
        reason
      }
    })
    events.append({
      type: eventType,
      scopeKind: 'project',
      scopeId: live2dProjectId,
      payload: {
        auditId: input.auditId,
        agentRunId: input.agentRunId,
        versionId: input.versionId,
        live2dProjectId,
        subjectAssetId: input.subjectAssetId,
        inputHash: input.inputHash,
        status: input.status,
        reason
      },
      requestId: ids.requestId,
      traceId: ids.traceId
    })
  }

  private toAuditDto(row: AuditRow, decisions?: DecisionRow[]): Live2DAuditDto {
    return {
      id: row.id,
      agentRunId: row.agent_run_id,
      live2dProjectVersionId: row.live2d_project_version_id,
      subjectAssetId: row.subject_asset_id,
      inputHash: row.input_hash,
      status: row.status,
      overall: row.overall,
      report: row.report_json === null ? null : parseReportJson(row.report_json),
      decisions: groupDecisions(decisions ?? this.decisionRows(row.id)),
      createdAt: row.created_at,
      finishedAt: row.finished_at
    }
  }

  private requireSubjectAsset(subjectAssetId: string): { sha256: string } {
    const asset = this.deps.assets.getAsset(subjectAssetId)
    if (!asset.mediaType.startsWith('image/')) {
      throw new AppError('REQUEST_INVALID', { reason: '审计主体必须是图片资产' })
    }
    return asset
  }

  private requireAllowedSubject(document: Live2DDocumentDto, subjectAssetId: string): void {
    const allowed = new Set<string>()
    const current = stateAssetId(document.state, 'subjectAssetId')
    if (current !== null) allowed.add(current)
    const auditSubject = stateAssetId(document.state, 'auditSubjectAssetId')
    if (auditSubject !== null) allowed.add(auditSubject)
    const layerReady = stateAssetId(document.state, 'layerReadyArtAssetId')
    if (layerReady !== null) allowed.add(layerReady)
    allowed.add(this.sourceArtworkAssetId(document.live2dProjectVersionId))
    if (!allowed.has(subjectAssetId)) {
      throw new AppError('REQUEST_INVALID', { reason: '审计主体未绑定到该准备文档' })
    }
  }

  private requireVisionSelection(
    projectVersionId: string,
    input: StartLive2DAuditInput
  ): {
    connectionId: string
    modelId: string
  } | null {
    if (input.vision === undefined) return null
    if (input.vision.consentToken.trim().length === 0) {
      throw new AppError('LIVE2D_AUDIT_CONSENT_REQUIRED', { projectVersionId })
    }
    const selection = { connectionId: input.vision.connectionId, modelId: input.vision.modelId }
    try {
      this.deps.connections.resolveModel(selection.connectionId, 'chat', selection.modelId, {
        requireVision: true
      })
    } catch (error) {
      throw new AppError('LIVE2D_AUDIT_PROVIDER_UNAVAILABLE', {
        connectionId: selection.connectionId,
        reason: failureCode(error)
      })
    }
    return selection
  }

  /**
   * 显式主体只由用户编辑设置；每次启动审计都把该次输入主体写为 auditSubjectAssetId，
   * 重审计另一个主体时不会被旧的审计主体覆盖，来源立绘也不会冒充当前主体。
   */
  private persistAuditInput(
    document: Live2DDocumentDto,
    input: StartLive2DAuditInput,
    ids: RequestIds
  ): void {
    const auditSubject = stateAssetId(document.state, 'auditSubjectAssetId')
    const targetMatches = sameTarget(document.state.target, input.target)
    if (auditSubject === input.subjectAssetId && targetMatches) return
    this.deps.documents.applyEdit(
      document.id,
      {
        state: {
          ...document.state,
          target: input.target,
          auditSubjectAssetId: input.subjectAssetId
        },
        source: 'manual',
        editRunId: null
      },
      document.rowVersion,
      ids
    )
  }

  private preparationDocument(projectVersionId: string): Live2DDocumentDto {
    const document = this.deps.documents
      .listVersionDocuments(projectVersionId)
      .find((candidate) => candidate.kind === 'preparation')
    if (document === undefined) {
      throw new AppError('SYS_INTERNAL', { reason: 'preparation document is missing' })
    }
    return document
  }

  private sourceArtworkAssetId(projectVersionId: string): string {
    const row = this.deps.db
      .prepare(
        `select av.artwork_asset_id as artworkAssetId
         from live2d_project_versions lpv
         join art_versions av on av.id = lpv.source_art_version_id
         where lpv.id = ?`
      )
      .get(projectVersionId) as { artworkAssetId: string } | undefined
    if (!row) throw new AppError('SYS_INTERNAL', { reason: 'source artwork is missing' })
    return row.artworkAssetId
  }

  private live2dProjectIdOf(projectVersionId: string): string {
    const row = this.deps.db
      .prepare('select live2d_project_id from live2d_project_versions where id = ?')
      .get(projectVersionId) as { live2d_project_id: string } | undefined
    if (!row) throw new AppError('SYS_INTERNAL', { reason: 'live2d project version is missing' })
    return row.live2d_project_id
  }

  /** markReady 是同步接口，无法等待 Harness；运行身份与 provider 创建后冻结，直接读一行完成同构校验。 */
  private agentRunSnapshot(agentRunId: string): AgentRunSnapshotRow | null {
    const row = this.deps.db
      .prepare(
        `select definition_id, provider_connection_id, provider_model_id
         from agent_runs where id = ?`
      )
      .get(agentRunId) as AgentRunSnapshotRow | undefined
    return row ?? null
  }

  private findRunByIdempotencyKey(idempotencyKey: string): AgentRunKeyRow | null {
    const row = this.deps.db
      .prepare(
        `select id, definition_id, definition_version, scope_kind, scope_id, input_hash,
                provider_connection_id, provider_model_id
         from agent_runs where idempotency_key = ?`
      )
      .get(idempotencyKey) as AgentRunKeyRow | undefined
    return row ?? null
  }

  private requireSameRunRequest(
    run: AgentRunKeyRow,
    request: {
      definitionId: string
      definitionVersion: string
      scope: { kind: string; id: string }
      context: Record<string, unknown>
      provider: { connectionId: string; modelId: string } | null
    }
  ): void {
    const inputHash = hashCanonical({
      definitionId: request.definitionId,
      definitionVersion: request.definitionVersion,
      scope: request.scope,
      context: request.context
    })
    const sameProvider =
      run.provider_connection_id === null || request.provider === null
        ? run.provider_connection_id === null && request.provider === null
        : run.provider_connection_id === request.provider.connectionId &&
          run.provider_model_id === request.provider.modelId
    const matches =
      run.definition_id === request.definitionId &&
      run.definition_version === request.definitionVersion &&
      run.scope_kind === request.scope.kind &&
      run.scope_id === request.scope.id &&
      run.input_hash === inputHash &&
      sameProvider
    if (!matches) throw new AppError('IDEMPOTENCY_KEY_REUSED', { scope: 'live2dAudit' })
  }

  private findAuditRow(auditId: string): AuditRow | null {
    if (!isId('live2dAudit', auditId)) return null
    const row = this.deps.db
      .prepare(`select ${AUDIT_COLUMNS} from live2d_suitability_audits where id = ?`)
      .get(auditId) as AuditRow | undefined
    return row ?? null
  }

  private findAuditByAgentRunId(agentRunId: string): AuditRow | null {
    const row = this.deps.db
      .prepare(`select ${AUDIT_COLUMNS} from live2d_suitability_audits where agent_run_id = ?`)
      .get(agentRunId) as AuditRow | undefined
    return row ?? null
  }

  private requireAuditRow(auditId: string): AuditRow {
    const row = this.findAuditRow(auditId)
    if (row === null) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'live2dAudit' })
    return row
  }

  private requireAuditForVersion(projectVersionId: string, auditId: string): AuditRow {
    const row = this.requireAuditRow(auditId)
    if (row.live2d_project_version_id !== projectVersionId) {
      throw new AppError('RESOURCE_NOT_FOUND', { resource: 'live2dAudit' })
    }
    return row
  }

  private requireReport(row: AuditRow): SuitabilityReport {
    if (row.report_json === null) {
      throw new AppError('REQUEST_INVALID', { reason: 'audit has no report' })
    }
    return parseReportJson(row.report_json)
  }

  private decisionRows(auditId: string): DecisionRow[] {
    return this.deps.db
      .prepare(`select ${DECISION_COLUMNS} from live2d_audit_decisions where audit_id = ? order by rowid asc`)
      .all(auditId) as DecisionRow[]
  }

  private internalIds(): RequestIds {
    return { requestId: newId('request'), traceId: newId('trace') }
  }
}

/** 脚本运行只接受工具结果形状的 proposal；消息与其它定义都不能作为检查证据。 */
function parseScriptProposal(run: AgentRunRecord): SuitabilityCheck[] {
  const output = run.output
  if (!isRecord(output) || output.kind !== 'proposal') {
    throw new AppError('LIVE2D_AUDIT_INVALID_OUTPUT', {
      agentRunId: run.id,
      reason: 'agent run output is missing'
    })
  }
  if (output.proposalSchema !== LIVE2D_PREPARATION_AUDIT_PROPOSAL_SCHEMA) {
    throw new AppError('LIVE2D_AUDIT_INVALID_OUTPUT', {
      agentRunId: run.id,
      reason: 'unexpected proposal schema'
    })
  }
  const parsed = scriptAuditResultSchema.safeParse(output.payload)
  if (!parsed.success) {
    throw new AppError('LIVE2D_AUDIT_INVALID_OUTPUT', {
      agentRunId: run.id,
      reason: 'script audit payload is invalid'
    })
  }
  return parsed.data.checks
}

/** 视觉审计的 provider 就是运行创建时冻结的选择；脚本运行没有对应项。 */
function visionOfRunRow(run: AgentRunSnapshotRow): { connectionId: string; modelId: string } | null {
  if (run.definition_id !== LIVE2D_PREPARATION_AUDIT_MODEL_ID) return null
  if (run.provider_connection_id === null || run.provider_model_id === null) return null
  return { connectionId: run.provider_connection_id, modelId: run.provider_model_id }
}
