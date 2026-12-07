import type Database from 'better-sqlite3'
import {
  hashCanonical,
  isTerminalRunStatus,
  newId,
  targetRequirementsSchema,
  type Live2DDocumentDto,
  type PlanPreparationInput,
  type ProviderModelSelection,
  type TargetRequirements
} from '@agent2live/contracts'
import type { AgentHarness, AgentRunRecord } from '@agent2live/agent-runtime'
import {
  LIVE2D_PREPARATION_DEFINITION_VERSION,
  LIVE2D_PREPARATION_PLAN_ID,
  LIVE2D_PREPARATION_PLAN_PROPOSAL_SCHEMA,
  live2dPreparationPlanDefinition,
  preparationPlanOutputSchema,
  type PreparationPlanOutput
} from './agent-definitions'
import { LIVE2D_DOCUMENT_AGENT_SCOPE } from '../scope'
import { AppError } from '../../platform/errors'
import type { EventStore } from '../../platform/events/store'
import type { AuditService } from '../../platform/services/audit'
import type { Clock } from '../../platform/services/clock'
import { withEvents } from '../../platform/services/events-buffer'
import type { ProviderConnectionService } from '../../services/provider-connections'
import type { RequestIds } from '../../platform/services/request-ids'
import type { Live2DDocumentService } from '../documents'
import type { Live2DEditRunService } from '../edit-runs'
import type { Live2DProjectService } from '../projects'

/** 规划输出即准备规格：文档状态、生成运行与候选快照都引用同一份结构。 */
export type PreparationSpec = PreparationPlanOutput

export interface PreparationSpecInput {
  target: TargetRequirements
  identityAnchors?: readonly string[] | undefined
  notes?: string | undefined
}

export interface PlanRunResult {
  agentRunId: string | null
  planHash: string
}

export interface PreparationPlannerDeps {
  db: Database.Database
  clock: Clock
  audit: Pick<AuditService, 'append'>
  events: EventStore
  documents: Live2DDocumentService
  editRuns: Live2DEditRunService
  projects: Live2DProjectService
  connections: Pick<ProviderConnectionService, 'list' | 'resolveModel'>
  agent: Pick<AgentHarness, 'createRun' | 'getRun'>
}

const DEFAULT_IDENTITY_ANCHORS = ['保持来源立绘的脸型、五官、发型、发色与服装配色一致']

const FINALIZE_POLL_INTERVAL_MS = 100

/** 定义墙钟之外再留一段收尾余量，避免恰好在限制边缘完成的运行永远不被采用。 */
const FINALIZE_GRACE_MS = 30_000

const BODY_RANGE_TEXT: Record<TargetRequirements['bodyRange'], string> = {
  full_body: '完整全身',
  half_body: '上半身到大腿的中性半身构图',
  bust: '头肩到胸口的胸像构图'
}

const MOTION_RANGE_TEXT: Record<TargetRequirements['motionRange'], string> = {
  low: '小幅',
  medium: '中等',
  high: '大幅'
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function internalIds(): RequestIds {
  return { requestId: newId('request'), traceId: newId('trace') }
}

function failureCode(error: unknown): string {
  if (isRecord(error)) {
    const code = error.code
    if (typeof code === 'string' && code.length > 0) return code.slice(0, 64)
  }
  return error instanceof Error ? error.name : 'UNKNOWN'
}

/** 运行存储已按幂等键收敛重复创建；请求层只需把冲突映射回稳定的领域错误。 */
function mapCreateRunError(error: unknown): never {
  if (isRecord(error) && error.code === 'IDEMPOTENCY_KEY_REUSED') {
    throw new AppError('IDEMPOTENCY_KEY_REUSED', { scope: 'live2dPreparationPlan' })
  }
  throw error
}

/** 锚点保持用户顺序、去重并裁剪到契约上限；缺省锚点只描述必须延续的身份事实。 */
function normalizeAnchors(anchors: readonly string[] | undefined): string[] {
  const seen = new Set<string>()
  const normalized: string[] = []
  for (const anchor of anchors ?? []) {
    const trimmed = anchor.trim().slice(0, 200)
    if (trimmed.length === 0 || seen.has(trimmed)) continue
    seen.add(trimmed)
    normalized.push(trimmed)
  }
  return normalized.length > 0 ? normalized.slice(0, 20) : [...DEFAULT_IDENTITY_ANCHORS]
}

function bodyRequirements(target: TargetRequirements): string {
  const hands = target.requireHands ? '双手完整可见' : '双手可不完整但不得遮挡'
  const feet = target.requireFeet ? '双脚完整可见' : '双脚可不入画但不得被裁切'
  return `${hands}，${feet}`
}

function backgroundRule(target: TargetRequirements): string {
  return target.background === 'transparent'
    ? '背景完全透明，主体边缘清晰，不出现地面阴影与环境色溢出。'
    : '使用单一纯色背景，背景与主体颜色保持足够距离，便于后续抠图。'
}

function expressionRule(target: TargetRequirements): string {
  const expressions = target.expressions.map((expression) => expression.trim()).filter(Boolean)
  if (expressions.length === 0) return '保持中性基础表情，面部不被头发或道具遮挡。'
  return `保持中性基础表情作为底板，表情差分可由分层覆盖：${expressions.join('、')}。`
}

/**
 * 确定性规格从目标与身份锚点直接派生：同一输入永远得到同一份 prompt block、
 * negative rule 与摘要，离线也能得到可执行的准备计划。
 */
export function buildPreparationSpec(input: PreparationSpecInput): PreparationSpec {
  const target = targetRequirementsSchema.parse({
    ...input.target,
    expressions: [...input.target.expressions]
  })
  const identityAnchors = normalizeAnchors(input.identityAnchors)
  // 目标备注与显式 notes 都表达同一条补充要求；目标里的输入不能因为未单独传递而丢失。
  const notes = (input.notes ?? input.target.notes)?.trim()
  const promptBlocks: PreparationSpec['promptBlocks'] = [
    {
      id: 'identity.preserve',
      category: 'identity',
      text: `保持角色身份与来源立绘一致，必须延续：${identityAnchors.join('、')}。`.slice(0, 4000),
      locked: true
    },
    {
      id: 'pose.body_range',
      category: 'pose',
      text: `${BODY_RANGE_TEXT[target.bodyRange]}，${bodyRequirements(target)}；正面中性站姿，动作幅度${MOTION_RANGE_TEXT[target.motionRange]}。`,
      locked: true
    },
    {
      id: 'expression.base',
      category: 'expression',
      text: expressionRule(target),
      locked: true
    },
    {
      id: 'background.separation',
      category: 'background',
      text: backgroundRule(target),
      locked: true
    },
    {
      id: 'layout.single_subject',
      category: 'layout',
      text: '单角色居中的完整立绘，画面不出现分格、拼版、多视图或第二个主体。',
      locked: true
    }
  ]
  if (notes !== undefined && notes.length > 0) {
    promptBlocks.push({
      id: 'source.notes',
      category: 'notes',
      text: notes.slice(0, 4000),
      locked: false
    })
  }
  const negativeRules = [
    '禁止裁切头顶、手部、脚部或画布边缘',
    '禁止多个角色并排、多视图、拼版或分格排版',
    '禁止肢体互相遮挡导致无法拆分为独立图层',
    '禁止大面积纯色平涂与低对比度色块合并',
    '禁止画面中出现文字、水印、对话框或标识',
    '禁止复杂道具、前景遮挡与背景装饰',
    target.background === 'transparent'
      ? '禁止不透明背景、地面阴影和环境色溢出'
      : '禁止透明背景、残留抠图边缘与背景渐变'
  ]
  const summary = [
    `单角色${BODY_RANGE_TEXT[target.bodyRange]}分层用立绘`,
    bodyRequirements(target),
    expressionRule(target),
    backgroundRule(target),
    `身份锚点：${identityAnchors.join('、')}`
  ]
    .join('；')
    .slice(0, 2000)
  return preparationPlanOutputSchema.parse({
    schemaVersion: 'live2d-preparation-plan/1',
    target,
    identityAnchors,
    promptBlocks,
    negativeRules,
    summary
  })
}

/** 规格 hash 是文档 planHash 的唯一来源，模型输出也按同一 canonical hash 冻结。 */
export function preparationPlanHash(spec: PreparationSpec): string {
  return hashCanonical(spec)
}

function lockedBlocksOf(spec: PreparationSpec): PreparationSpec['promptBlocks'] {
  return spec.promptBlocks.filter((block) => block.locked)
}

/** 只有通过输出 schema 校验的计划才能参与生成与候选快照。 */
export function readPreparationPlan(state: Record<string, unknown>): PreparationSpec | null {
  const parsed = preparationPlanOutputSchema.safeParse(state.plan)
  return parsed.success ? parsed.data : null
}

export function preparationPlanHashOfState(state: Record<string, unknown>): string | null {
  return stringOf(state.planHash)
}

/** 第一个启用且带聊天模型的连接即模型规划与生成运行的默认选择。 */
export function resolveChatSelection(
  connections: Pick<ProviderConnectionService, 'list' | 'resolveModel'>
): ProviderModelSelection | null {
  for (const connection of connections.list()) {
    if (!connection.enabled) continue
    try {
      return connections.resolveModel(connection.id, 'chat')
    } catch {
      // 没有聊天模型的连接不参与选择；继续尝试下一个启用连接。
    }
  }
  return null
}

export function requireChatSelection(
  connections: Pick<ProviderConnectionService, 'list' | 'resolveModel'>
): ProviderModelSelection {
  const selection = resolveChatSelection(connections)
  if (selection === null) {
    throw new AppError('LIVE2D_AUDIT_PROVIDER_UNAVAILABLE', { reason: 'NO_CHAT_PROVIDER' })
  }
  return selection
}

/**
 * 规划服务先把确定性规格写入文档，再按用户选择启动模型细化运行；
 * 模型输出只有在文档基底未变化时才替换规格，过期输出不会覆盖新的用户编辑。
 */
export class PreparationPlannerService {
  constructor(private readonly deps: PreparationPlannerDeps) {}

  async plan(
    projectVersionId: string,
    input: PlanPreparationInput,
    idempotencyKey: string,
    ids: RequestIds = internalIds()
  ): Promise<PlanRunResult> {
    this.deps.projects.getVersion(projectVersionId)
    const document = this.preparationDocument(projectVersionId)
    const spec = buildPreparationSpec(input)
    const planHash = preparationPlanHash(spec)
    const runKey = `live2d.plan:${hashCanonical({ projectVersionId, idempotencyKey }).slice(0, 64)}`
    const existingRunId = input.model === undefined ? null : this.findRunIdByIdempotencyKey(runKey)
    if (existingRunId !== null) {
      // 重放不重新写确定性规格：已细化的计划保持原样，未收尾的运行继续按原基底收尾。
      const run = await this.deps.agent.getRun(existingRunId)
      if (run === null) return { agentRunId: existingRunId, planHash }
      this.requireSamePlanRun(run, document.id, planHash)
      const baseContentHash = stringOf(run.baseHashes.live2dDocument)
      const runTarget = isRecord(run.context) ? run.context.target : null
      if (baseContentHash !== null && runTarget !== null) {
        void this.finalizePlanRun(run.id, {
          planHash,
          baseContentHash,
          targetHash: hashCanonical(runTarget),
          baseSpec: spec
        }).catch((error: unknown) => {
          console.error('live2d plan finalize failed', { runId: run.id, code: failureCode(error) })
        })
      }
      return { agentRunId: run.id, planHash }
    }

    const previousHash = preparationPlanHashOfState(document.state)
    const stored = this.storePlan(document, spec, planHash, ids)
    if (previousHash !== null && previousHash !== planHash) {
      this.markAiCandidatesStale(stored, planHash)
    }
    if (input.model === undefined) return { agentRunId: null, planHash }

    const selection = this.requireModelSelection(input.model)
    let run: AgentRunRecord
    try {
      run = await this.deps.agent.createRun({
        definitionId: LIVE2D_PREPARATION_PLAN_ID,
        definitionVersion: LIVE2D_PREPARATION_DEFINITION_VERSION,
        scope: { kind: LIVE2D_DOCUMENT_AGENT_SCOPE, id: stored.id },
        context: {
          projectVersionId,
          documentId: stored.id,
          documentKind: 'preparation',
          target: spec.target,
          planHash,
          identityAnchors: spec.identityAnchors
        },
        provider: { connectionId: selection.providerConnectionId, modelId: selection.modelId },
        idempotencyKey: runKey
      })
    } catch (error) {
      mapCreateRunError(error)
    }
    const baseContentHash = stringOf(run.baseHashes.live2dDocument)
    if (baseContentHash !== null) {
      void this.finalizePlanRun(run.id, {
        planHash,
        baseContentHash,
        targetHash: hashCanonical(spec.target),
        baseSpec: spec
      }).catch((error: unknown) => {
        console.error('live2d plan finalize failed', { runId: run.id, code: failureCode(error) })
      })
    }
    return { agentRunId: run.id, planHash }
  }

  private storePlan(
    document: Live2DDocumentDto,
    spec: PreparationSpec,
    planHash: string,
    ids: RequestIds
  ): Live2DDocumentDto {
    return this.deps.documents.applyEdit(
      document.id,
      {
        state: {
          ...document.state,
          target: spec.target,
          identityAnchors: spec.identityAnchors,
          plan: spec,
          planHash
        },
        source: 'manual',
        editRunId: null
      },
      document.rowVersion,
      ids
    )
  }

  /** 计划被替换后旧候选不再代表当前规格；候选仍保留原有基底与证据供审计核对。 */
  private markAiCandidatesStale(document: Live2DDocumentDto, planHash: string): void {
    const rows = this.deps.db
      .prepare(
        `select id, agent_run_id from live2d_edit_runs
         where document_id = ? and operation_source = 'ai' and status = 'preview_ready'`
      )
      .all(document.id) as Array<{ id: string; agent_run_id: string }>
    if (rows.length === 0) return
    const now = this.deps.clock.now()
    const live2dProjectId = this.live2dProjectIdOf(document.live2dProjectVersionId)
    withEvents(this.deps.db, this.deps.events, (events) => {
      this.deps.db
        .prepare(
          `update live2d_edit_runs
           set status = 'stale', finished_at = ?
           where document_id = ? and operation_source = 'ai' and status = 'preview_ready'`
        )
        .run(now, document.id)
      for (const row of rows) {
        const ids = internalIds()
        this.deps.audit.append({
          actor: { kind: 'local-user' },
          action: 'live2d_edit_run.stale',
          targetType: 'live2d_edit_run',
          targetId: row.id,
          outcome: 'success',
          requestId: ids.requestId,
          traceId: ids.traceId,
          metadata: {
            agentRunId: row.agent_run_id,
            documentId: document.id,
            live2dProjectVersionId: document.live2dProjectVersionId,
            planHash
          }
        })
        events.append({
          type: 'live2d.edit_run.stale',
          scopeKind: 'project',
          scopeId: live2dProjectId,
          payload: {
            runId: row.id,
            agentRunId: row.agent_run_id,
            documentId: document.id,
            versionId: document.live2dProjectVersionId,
            live2dProjectId,
            status: 'stale',
            planHash
          },
          requestId: ids.requestId,
          traceId: ids.traceId
        })
      }
    })
  }

  private findRunIdByIdempotencyKey(idempotencyKey: string): string | null {
    const row = this.deps.db
      .prepare('select id from agent_runs where idempotency_key = ?')
      .get(idempotencyKey) as { id: string } | undefined
    return row?.id ?? null
  }

  /** 幂等键只复现同一份计划请求：定义、作用域或确定性 hash 不同都按键复用拒绝。 */
  private requireSamePlanRun(run: AgentRunRecord, documentId: string, planHash: string): void {
    const sameContext =
      isRecord(run.context) && run.context.planHash === planHash && run.context.documentId === documentId
    if (
      run.definitionId !== LIVE2D_PREPARATION_PLAN_ID ||
      run.definitionVersion !== LIVE2D_PREPARATION_DEFINITION_VERSION ||
      run.scope.kind !== LIVE2D_DOCUMENT_AGENT_SCOPE ||
      run.scope.id !== documentId ||
      !sameContext
    ) {
      throw new AppError('IDEMPOTENCY_KEY_REUSED', { scope: 'live2dPreparationPlan' })
    }
  }

  private live2dProjectIdOf(projectVersionId: string): string {
    const row = this.deps.db
      .prepare('select live2d_project_id from live2d_project_versions where id = ?')
      .get(projectVersionId) as { live2d_project_id: string } | undefined
    if (!row) throw new AppError('SYS_INTERNAL', { reason: 'live2d project version is missing' })
    return row.live2d_project_id
  }

  private requireModelSelection(model: { connectionId: string; modelId: string }): ProviderModelSelection {
    try {
      return this.deps.connections.resolveModel(model.connectionId, 'chat', model.modelId)
    } catch (error) {
      throw new AppError('LIVE2D_AUDIT_PROVIDER_UNAVAILABLE', {
        connectionId: model.connectionId,
        reason: failureCode(error)
      })
    }
  }

  /**
   * 模型细化只写入编辑候选：文档保留确定性规格，用户接受后才更新计划。
   * 锁定块、负向规则与身份锚点必须逐 hash 保留，任何漂移都只记拒绝事件。
   */
  private async finalizePlanRun(
    runId: string,
    expected: {
      planHash: string
      baseContentHash: string
      targetHash: string
      baseSpec: PreparationSpec
    }
  ): Promise<void> {
    const ids = internalIds()
    let run = await this.deps.agent.getRun(runId)
    if (run === null) return
    if (this.deps.editRuns.findByAgentRunId(runId) !== null) return
    const deadline = Date.now() + live2dPreparationPlanDefinition.limits.maxWallTimeMs + FINALIZE_GRACE_MS
    while (!isTerminalRunStatus(run.status)) {
      if (Date.now() >= deadline) return
      await delay(FINALIZE_POLL_INTERVAL_MS)
      const next = await this.deps.agent.getRun(runId)
      if (next === null) return
      run = next
    }
    if (run.status !== 'completed') return
    if (run.scope.kind !== LIVE2D_DOCUMENT_AGENT_SCOPE) return
    const payload = this.parsePlanProposal(run)
    if (payload === null) return
    const rejection = this.refinementRejection(payload, expected)
    if (rejection !== null) {
      this.recordRefinementRejected(runId, run.scope.id, rejection)
      return
    }
    let current: Live2DDocumentDto
    try {
      current = this.deps.documents.get(run.scope.id)
    } catch {
      return
    }
    // 文档在运行期间被编辑时，模型输出不再代表当前基底，也不应成为可接受候选。
    if (current.contentHash !== expected.baseContentHash) return
    const refinedHash = preparationPlanHash(payload)
    if (refinedHash === expected.planHash) return
    const candidateState: Record<string, unknown> = {
      ...current.state,
      target: payload.target,
      identityAnchors: payload.identityAnchors,
      plan: payload,
      planHash: refinedHash
    }
    try {
      await this.deps.editRuns.recordCandidate({
        agentRunId: run.id,
        documentId: current.id,
        definitionId: LIVE2D_PREPARATION_PLAN_ID,
        definitionVersion: LIVE2D_PREPARATION_DEFINITION_VERSION,
        baseRowVersion: current.rowVersion,
        baseContentHash: expected.baseContentHash,
        intent: '将模型细化的准备规格预览为待接受的编辑候选',
        operationSource: 'ai',
        proposalSchema: LIVE2D_PREPARATION_PLAN_PROPOSAL_SCHEMA,
        proposalHash: refinedHash,
        context: {
          planHash: expected.planHash,
          refinedPlanHash: refinedHash,
          target: payload.target
        },
        candidateState,
        beforeAssetIds: [],
        afterAssetIds: [],
        evidence: {
          planHash: expected.planHash,
          refinedPlanHash: refinedHash,
          lockedBlockHash: hashCanonical(lockedBlocksOf(payload)),
          negativeRulesHash: hashCanonical(payload.negativeRules),
          identityAnchorsHash: hashCanonical(payload.identityAnchors)
        },
        ids
      })
    } catch (error) {
      const code = failureCode(error)
      if (code === 'LIVE2D_EDIT_RUN_STALE' || code === 'RESOURCE_NOT_FOUND') return
      throw error
    }
  }

  /** 确定性约束以 canonical hash 比较，避免模型只改空白或顺序就绕过锁定语义。 */
  private refinementRejection(
    payload: PreparationSpec,
    expected: {
      targetHash: string
      baseSpec: PreparationSpec
    }
  ): string | null {
    if (hashCanonical(payload.target) !== expected.targetHash) return 'TARGET_CHANGED'
    if (hashCanonical(lockedBlocksOf(payload)) !== hashCanonical(lockedBlocksOf(expected.baseSpec))) {
      return 'LOCKED_BLOCKS_CHANGED'
    }
    if (hashCanonical(payload.negativeRules) !== hashCanonical(expected.baseSpec.negativeRules)) {
      return 'NEGATIVE_RULES_CHANGED'
    }
    if (hashCanonical(payload.identityAnchors) !== hashCanonical(expected.baseSpec.identityAnchors)) {
      return 'IDENTITY_ANCHORS_CHANGED'
    }
    return null
  }

  private recordRefinementRejected(runId: string, documentId: string, reason: string): void {
    const ids = internalIds()
    this.deps.audit.append({
      actor: { kind: 'local-user' },
      action: 'live2d_plan.refinement_rejected',
      targetType: 'agent_run',
      targetId: runId,
      outcome: 'failed',
      requestId: ids.requestId,
      traceId: ids.traceId,
      metadata: { documentId, reason }
    })
    console.error('live2d plan refinement rejected', { runId, reason })
  }

  private parsePlanProposal(run: AgentRunRecord): PreparationSpec | null {
    const output = run.output
    if (!isRecord(output)) return null
    if (output.kind !== 'proposal' || output.proposalSchema !== LIVE2D_PREPARATION_PLAN_PROPOSAL_SCHEMA) {
      return null
    }
    const parsed = preparationPlanOutputSchema.safeParse(output.payload)
    return parsed.success ? parsed.data : null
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
}
