import type { ZodError } from 'zod'
import {
  SUITABILITY_CHECK_IDS,
  suitabilityReportSchema,
  visionObservationSchema,
  type SuitabilityCheck,
  type SuitabilityCheckId,
  type SuitabilityCheckStatus,
  type SuitabilityOverall,
  type SuitabilityReport,
  type TargetRequirements,
  type VisionObservation
} from '@agent2live/contracts'
import type { AgentRunRecord } from '@agent2live/agent-runtime'
import {
  LIVE2D_PREPARATION_AUDIT_MODEL_ID,
  LIVE2D_PREPARATION_AUDIT_PROPOSAL_SCHEMA,
  LIVE2D_PREPARATION_DEFINITION_VERSION
} from '../../agent/definitions/live2d-preparation'
import { AppError } from '../../errors'

/** 置信度不足的非结构性视觉阻塞只能作为警告，用户仍可据此决定是否继续。 */
export const VISION_BLOCKER_CONFIDENCE = 0.75

const MAX_MESSAGE_LENGTH = 500

const MAX_SUMMARY_LENGTH = 2000

/** 视觉审计输出的稳定证据：解析后的观察、来源 run 与当时的 Provider 选择。 */
export interface VisionAuditInput {
  observation: VisionObservation
  agentRunId: string
  provider: { connectionId: string; modelId: string } | null
}

/** 像素审计能独立决定的检查；其余检查没有视觉证据时只能等待用户补充。 */
const PIXEL_CHECKS: ReadonlySet<SuitabilityCheckId> = new Set([
  'canvas.bounds',
  'resolution.min',
  'background.separability',
  'color.separation',
  'subject.count',
  'layout.montage',
  'body.range'
])

/** 语义检查在视觉检测缺席时一律 incomplete，不能沿用脚本的 not_applicable。 */
const SEMANTIC_CHECKS: ReadonlySet<SuitabilityCheckId> = new Set([
  'pose.occlusion',
  'expression.info',
  'text.presence',
  'props.risk',
  'identity.anchors'
])

/** 文字、拼贴与主体数量属于硬结构问题，低置信度的视觉阻塞也不能降级。 */
const STRUCTURAL_BLOCKER_CHECKS: ReadonlySet<SuitabilityCheckId> = new Set([
  'text.presence',
  'layout.montage',
  'subject.count'
])

/** 状态严重度只用于合并两路证据；not_applicable 视为最低，与 missing 等价。 */
const STATUS_RANK: Record<SuitabilityCheckStatus, number> = {
  not_applicable: 0,
  pass: 1,
  warning: 2,
  needs_user: 3,
  blocker: 4
}

const STATUS_LABEL: Record<SuitabilityCheckStatus, string> = {
  not_applicable: '不适用',
  pass: '通过',
  warning: '警告',
  needs_user: '需用户确认',
  blocker: '阻塞'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function clampText(value: string, limit: number): string {
  return value.length <= limit ? value : value.slice(0, limit)
}

/** 错误详情上限由稳定错误码约束，截断后仍保留 run 归属与首个校验问题。 */
function invalidOutput(agentRunId: string, reason: string): AppError {
  return new AppError('LIVE2D_AUDIT_INVALID_OUTPUT', {
    agentRunId: clampText(agentRunId, 64),
    reason: clampText(reason, 200)
  })
}

function issueReason(error: ZodError): string {
  const issue = error.issues[0]
  if (issue === undefined) return 'vision observation payload is invalid'
  const path = issue.path.length > 0 ? issue.path.join('.') : 'payload'
  return `vision observation invalid at ${path}: ${issue.message}`
}

/**
 * 视觉审计的结果只能来自模型定义产生的 proposal；消息、子结果或缺失输出
 * 都不是可复核的观察，必须带着 run 归属拒绝。
 */
export function parseVisionProposal(input: { output: unknown; agentRunId: string }): VisionObservation {
  const output = input.output
  if (!isRecord(output)) {
    throw invalidOutput(input.agentRunId, 'agent run output is missing')
  }
  if (output.kind !== 'proposal') {
    throw invalidOutput(input.agentRunId, `agent run output kind is ${String(output.kind)}`)
  }
  if (output.proposalSchema !== LIVE2D_PREPARATION_AUDIT_PROPOSAL_SCHEMA) {
    throw invalidOutput(input.agentRunId, `unexpected proposal schema ${String(output.proposalSchema)}`)
  }
  const parsed = visionObservationSchema.safeParse(output.payload)
  if (!parsed.success) {
    throw invalidOutput(input.agentRunId, issueReason(parsed.error))
  }
  const seen = new Set<SuitabilityCheckId>()
  for (const check of parsed.data.checks) {
    if (seen.has(check.id)) {
      throw invalidOutput(input.agentRunId, `duplicate vision check id ${check.id}`)
    }
    seen.add(check.id)
  }
  return parsed.data
}

/**
 * 只有完成态、固定定义身份且输出为视觉 proposal 的 run 才能作为证据；
 * 其他状态说明最终报告会在无完整观察的基础上生成，必须拒绝。
 */
export function visionInputFromAgentRun(run: AgentRunRecord | null, agentRunId: string): VisionAuditInput {
  if (run === null || run.id !== agentRunId) {
    throw new AppError('RESOURCE_NOT_FOUND', { resource: 'agentRun' })
  }
  if (run.definitionId !== LIVE2D_PREPARATION_AUDIT_MODEL_ID) {
    throw invalidOutput(agentRunId, `agent run definition ${run.definitionId} is not the vision audit`)
  }
  if (run.definitionVersion !== LIVE2D_PREPARATION_DEFINITION_VERSION) {
    throw invalidOutput(agentRunId, `agent run definition version ${run.definitionVersion} is not supported`)
  }
  if (run.status !== 'completed') {
    throw invalidOutput(agentRunId, `agent run status ${run.status} is not completed`)
  }
  return {
    observation: parseVisionProposal({ output: run.output, agentRunId }),
    agentRunId,
    provider: run.provider
  }
}

function needsUserCheck(id: SuitabilityCheckId, message: string): SuitabilityCheck {
  return { id, status: 'needs_user', message: clampText(message, MAX_MESSAGE_LENGTH) }
}

/** 没有视觉证据时，像素检查保留脚本结论，语义检查一律等待用户补充信息。 */
function withoutVision(
  id: SuitabilityCheckId,
  script: SuitabilityCheck,
  visionEnabled: boolean
): SuitabilityCheck {
  if (PIXEL_CHECKS.has(id) || !SEMANTIC_CHECKS.has(id)) return script
  return needsUserCheck(
    id,
    visionEnabled ? `视觉检测未返回 ${id} 的结果，无法确认该项检查。` : `视觉检测未启用，无法确认 ${id}。`
  )
}

function visionStatusOf(
  id: SuitabilityCheckId,
  vision: VisionObservation['checks'][number]
): {
  status: SuitabilityCheckStatus
  message: string
} {
  if (
    vision.status === 'blocker' &&
    !STRUCTURAL_BLOCKER_CHECKS.has(id) &&
    vision.confidence < VISION_BLOCKER_CONFIDENCE
  ) {
    return {
      status: 'warning',
      message: `视觉检测置信度 ${vision.confidence.toFixed(2)} 低于 ${VISION_BLOCKER_CONFIDENCE}，按警告处理：${vision.message}`
    }
  }
  return { status: vision.status, message: vision.message }
}

/**
 * 两路证据按严重度合并：视觉结论更强时取代脚本，脚本结论同等或更强时保留；
 * 只有脚本阻塞与视觉通过构成直接矛盾，交还用户决定而不是静默采信任一方。
 */
function mergeCheck(
  id: SuitabilityCheckId,
  script: SuitabilityCheck,
  vision: VisionObservation['checks'][number] | undefined,
  visionEnabled: boolean
): SuitabilityCheck {
  if (vision === undefined) return withoutVision(id, script, visionEnabled)
  const merged = visionStatusOf(id, vision)
  if (script.status === 'blocker' && merged.status === 'pass') {
    return needsUserCheck(
      id,
      `脚本检查判定为阻塞，视觉检测为${STATUS_LABEL[merged.status]}，冲突需要用户确认。脚本：${script.message}；视觉：${vision.message}`
    )
  }
  if (STATUS_RANK[merged.status] >= STATUS_RANK[script.status]) {
    return {
      id,
      status: merged.status,
      message: clampText(merged.message, MAX_MESSAGE_LENGTH),
      confidence: vision.confidence
    }
  }
  return script
}

function checksById<T extends { id: SuitabilityCheckId }>(checks: readonly T[]): Map<SuitabilityCheckId, T> {
  const byId = new Map<SuitabilityCheckId, T>()
  for (const check of checks) {
    if (!byId.has(check.id)) byId.set(check.id, check)
  }
  return byId
}

/** 总体状态与契约保持一致：阻塞压过待补充，再压过警告；not_applicable 不参与。 */
function overallFor(checks: readonly SuitabilityCheck[]): SuitabilityOverall {
  if (checks.some((check) => check.status === 'blocker')) return 'blocker'
  if (checks.some((check) => check.status === 'needs_user')) return 'incomplete'
  if (checks.some((check) => check.status === 'warning')) return 'warning'
  return 'pass'
}

/** 摘要只保留计数和前三个阻塞项；每项消息截短，避免多阻塞时超出字段上限。 */
function summarize(checks: readonly SuitabilityCheck[], overall: SuitabilityOverall): string {
  const counts = new Map<SuitabilityCheckStatus, number>()
  for (const check of checks) counts.set(check.status, (counts.get(check.status) ?? 0) + 1)
  const segments = [
    `总体${STATUS_LABEL[overall === 'incomplete' ? 'needs_user' : overall]}。`,
    `共 ${checks.length} 项检查：通过 ${counts.get('pass') ?? 0}，警告 ${counts.get('warning') ?? 0}，需用户确认 ${counts.get('needs_user') ?? 0}，阻塞 ${counts.get('blocker') ?? 0}，不适用 ${counts.get('not_applicable') ?? 0}。`
  ]
  const blockers = checks
    .filter((check) => check.status === 'blocker')
    .slice(0, 3)
    .map((check) => `${check.id}：${clampText(check.message, 80)}`)
  if (blockers.length > 0) segments.push(`主要阻塞项：${blockers.join('；')}。`)
  return clampText(segments.join(''), MAX_SUMMARY_LENGTH)
}

/**
 * 报告固定按十二项检查顺序输出；脚本结果与视觉观察各自按 id 对齐后逐项合并，
 * 缺失的脚本结果按待补充处理，最终仍经契约 schema 校验一次。
 */
export function mergeAudit(input: {
  script: { checks: SuitabilityCheck[] }
  vision: VisionObservation | null
  target: TargetRequirements
}): SuitabilityReport {
  const scriptById = checksById(input.script.checks)
  const visionById = checksById(input.vision?.checks ?? [])
  const checks = SUITABILITY_CHECK_IDS.map((id) => {
    const script: SuitabilityCheck = scriptById.get(id) ?? {
      id,
      status: 'needs_user',
      message: `脚本检查缺少 ${id} 的结果。`
    }
    return mergeCheck(id, script, visionById.get(id), input.vision !== null)
  })
  const overall = overallFor(checks)
  return suitabilityReportSchema.parse({
    schemaVersion: 'live2d-suitability-report/1',
    target: input.target,
    overall,
    checks,
    summary: summarize(checks, overall)
  })
}
