import { z } from 'zod'
import {
  targetRequirementsSchema,
  visionObservationSchema,
  type Live2DDocumentDto,
  type TargetRequirements
} from '@agent2live/contracts'
import type { AgentDefinition, ContextSection } from '@agent2live/agent-runtime'
import { normalizeText } from '../../prompt/normalize'
import {
  IMAGE_GENERATE_TOOL_ID,
  IMAGE_INSPECT_TOOL_ID,
  IMAGE_OBSERVE_TOOL_ID,
  readyArtGenerationResultSchema,
  scriptAuditResultSchema,
  visionObserveResultSchema
} from '../tools/live2d-preparation'

export const LIVE2D_PREPARATION_AUDIT_SCRIPT_ID = 'live2d.preparation.audit.script'

export const LIVE2D_PREPARATION_AUDIT_MODEL_ID = 'live2d.preparation.audit.model'

export const LIVE2D_PREPARATION_PLAN_ID = 'live2d.preparation.plan'

export const LIVE2D_PREPARATION_READY_ART_ID = 'live2d.preparation.ready_art'

export const LIVE2D_PREPARATION_DEFINITION_VERSION = '1.0.0'

export const LIVE2D_PREPARATION_AUDIT_PROPOSAL_SCHEMA = 'live2d-preparation-audit/1'

export const LIVE2D_PREPARATION_PLAN_PROPOSAL_SCHEMA = 'live2d-preparation-plan/1'

export const LIVE2D_PREPARATION_READY_ART_PROPOSAL_SCHEMA = 'live2d-preparation-ready-art/1'

const NOT_AVAILABLE = '(none)'

const NOT_FROZEN = '(unfrozen)'

/** 领域快照固定同一版本的三份文档；工具输入只从准备文档派生。 */
export interface Live2DPreparationSnapshot {
  schemaVersion: string
  projectVersionId: string
  documentId: string
  documentKind: string
  documents: {
    preparation: Live2DDocumentDto
    layers: Live2DDocumentDto
    rig: Live2DDocumentDto
  }
}

export const preparationPlanOutputSchema = z
  .object({
    schemaVersion: z.literal('live2d-preparation-plan/1'),
    target: targetRequirementsSchema,
    identityAnchors: z.array(z.string().min(1).max(200)).max(20),
    promptBlocks: z
      .array(
        z
          .object({
            id: z.string().min(1).max(64),
            category: z.string().min(1).max(40),
            text: z.string().min(1).max(4000),
            locked: z.boolean()
          })
          .strict()
      )
      .max(64),
    negativeRules: z.array(z.string().min(1).max(500)).max(32),
    summary: z.string().max(2000)
  })
  .strict()

export type PreparationPlanOutput = z.infer<typeof preparationPlanOutputSchema>

export interface PreparationAuditScriptInput {
  projectVersionId: string
  subjectAssetId: string
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function stringsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0)
}

function snapshotOf(value: unknown): Live2DPreparationSnapshot {
  const record = recordOf(value)
  const documents = record === null ? null : recordOf(record.documents)
  if (record === null || documents === null || recordOf(documents.preparation) === null) {
    throw new Error('live2d preparation snapshot is missing documents.preparation')
  }
  return record as unknown as Live2DPreparationSnapshot
}

function projectVersionIdOf(snapshot: Live2DPreparationSnapshot): string {
  const projectVersionId = stringOf(snapshot.projectVersionId)
  if (projectVersionId === null) {
    throw new Error('live2d preparation snapshot is missing projectVersionId')
  }
  return projectVersionId
}

function preparationStateOf(snapshot: unknown): Record<string, unknown> {
  return recordOf(snapshotOf(snapshot).documents.preparation.state) ?? {}
}

/**
 * 工作流输入只取冻结文档里的来源资产，定义本身不携带任何动态资产 id。
 * 审计主体优先于显式主体，其次回退到已上传的分层用立绘。
 */
export function preparationSubjectAssetId(snapshot: unknown): string {
  const state = preparationStateOf(snapshot)
  const subjectAssetId =
    stringOf(state.auditSubjectAssetId) ??
    stringOf(state.layerReadyArtAssetId) ??
    stringOf(state.subjectAssetId)
  if (subjectAssetId === null) {
    throw new Error('live2d preparation snapshot is missing documents.preparation.state.subjectAssetId')
  }
  return subjectAssetId
}

export function preparationAuditScriptInput(snapshot: unknown): PreparationAuditScriptInput {
  const view = snapshotOf(snapshot)
  return {
    projectVersionId: projectVersionIdOf(view),
    subjectAssetId: preparationSubjectAssetId(view)
  }
}

function targetOf(state: Record<string, unknown>): TargetRequirements | null {
  const parsed = targetRequirementsSchema.safeParse(state.target)
  return parsed.success ? parsed.data : null
}

interface PreparationAuditView {
  auditId: string | null
  status: string | null
  overall: string | null
  summary: string | null
}

function auditOf(state: Record<string, unknown>): PreparationAuditView | null {
  const audit = recordOf(state.audit)
  if (audit === null) return null
  return {
    auditId: stringOf(audit.auditId),
    status: stringOf(audit.status),
    overall: stringOf(audit.overall),
    summary: stringOf(audit.summary)
  }
}

interface PreparationPlanView {
  planHash: string | null
  identityAnchors: string[]
  summary: string | null
}

function planOf(state: Record<string, unknown>): PreparationPlanView {
  const plan = recordOf(state.plan)
  const anchors = stringsOf(plan?.identityAnchors)
  return {
    planHash: stringOf(plan?.planHash) ?? stringOf(state.planHash),
    identityAnchors: anchors.length > 0 ? anchors : stringsOf(state.identityAnchors),
    summary: stringOf(plan?.summary)
  }
}

function targetLines(target: TargetRequirements): string[] {
  const expressions = target.expressions.map(normalizeText)
  return [
    `bodyRange=${target.bodyRange}`,
    `requireHands=${String(target.requireHands)} requireFeet=${String(target.requireFeet)}`,
    `mouthShapes=${target.mouthShapes} motionRange=${target.motionRange} background=${target.background}`,
    `expressions=${expressions.length > 0 ? expressions.join(', ') : NOT_AVAILABLE}`,
    `notes=${target.notes === undefined ? NOT_AVAILABLE : normalizeText(target.notes)}`
  ]
}

function preparationLines(view: Live2DPreparationSnapshot, state: Record<string, unknown>): string[] {
  const audit = auditOf(state)
  return [
    `projectVersionId=${view.projectVersionId}`,
    `documentId=${view.documentId} kind=${view.documentKind}`,
    `subjectAssetId=${stringOf(state.subjectAssetId) ?? NOT_AVAILABLE}`,
    `sourceArtVersionId=${stringOf(state.sourceArtVersionId) ?? NOT_AVAILABLE}`,
    `layerReadyArtAssetId=${stringOf(state.layerReadyArtAssetId) ?? NOT_AVAILABLE}`,
    `characterReferenceBoardAssetId=${stringOf(state.characterReferenceBoardAssetId) ?? NOT_AVAILABLE}`,
    audit === null
      ? `audit=${NOT_AVAILABLE}`
      : `audit status=${audit.status ?? NOT_AVAILABLE} overall=${audit.overall ?? NOT_AVAILABLE}`
  ]
}

function targetSection(state: Record<string, unknown>): ContextSection {
  const target = targetOf(state)
  return {
    id: 'target',
    kind: 'summary',
    text: target === null ? NOT_AVAILABLE : targetLines(target).join('\n')
  }
}

function preparationSection(view: Live2DPreparationSnapshot, state: Record<string, unknown>): ContextSection {
  return {
    id: 'preparation',
    kind: 'summary',
    text: preparationLines(view, state).join('\n')
  }
}

function auditSection(state: Record<string, unknown>): ContextSection {
  const audit = auditOf(state)
  return {
    id: 'audit',
    kind: 'summary',
    text:
      audit === null
        ? NOT_AVAILABLE
        : [
            `auditId=${audit.auditId ?? NOT_AVAILABLE}`,
            `status=${audit.status ?? NOT_AVAILABLE}`,
            `overall=${audit.overall ?? NOT_AVAILABLE}`,
            `summary=${audit.summary === null ? NOT_AVAILABLE : normalizeText(audit.summary)}`
          ].join('\n')
  }
}

function planSection(state: Record<string, unknown>): ContextSection {
  const plan = planOf(state)
  return {
    id: 'plan',
    kind: 'summary',
    text: [
      `planHash=${plan.planHash ?? NOT_FROZEN}`,
      `identityAnchors=${
        plan.identityAnchors.length > 0 ? plan.identityAnchors.map(normalizeText).join(', ') : NOT_AVAILABLE
      }`,
      `planSummary=${plan.summary === null ? NOT_AVAILABLE : normalizeText(plan.summary)}`
    ].join('\n')
  }
}

function subjectSection(state: Record<string, unknown>): ContextSection {
  const assetId = stringOf(state.subjectAssetId)
  if (assetId === null) {
    return { id: 'subject', kind: 'sampled', text: NOT_AVAILABLE }
  }
  return {
    id: 'subject',
    kind: 'sampled',
    text: `- assetId=${assetId} role=subject`,
    media: [{ assetId, mimeType: 'image/png' }]
  }
}

function auditProjection(snapshot: unknown): ContextSection[] {
  const view = snapshotOf(snapshot)
  const state = preparationStateOf(view)
  return [targetSection(state), preparationSection(view, state), subjectSection(state)]
}

function planProjection(snapshot: unknown): ContextSection[] {
  const view = snapshotOf(snapshot)
  const state = preparationStateOf(view)
  return [targetSection(state), preparationSection(view, state), auditSection(state)]
}

function readyArtProjection(snapshot: unknown): ContextSection[] {
  const view = snapshotOf(snapshot)
  const state = preparationStateOf(view)
  return [planSection(state), preparationSection(view, state), subjectSection(state)]
}

const AUDIT_SCRIPT_SYSTEM_POLICY = '在冻结的 Live2D 准备文档上运行确定性适用性检查，不生成额外文本。'

const AUDIT_MODEL_SYSTEM_POLICY = [
  'You review the frozen Live2D preparation artwork and report visual evidence the deterministic checks cannot decide.',
  'Call image.inspect once for the deterministic report, then call image.observe with cropIds chosen from head, hands, feet; each call returns bounded crops as asset references.',
  'Report only the visual checks you can verify from the supplied image and its bounded crops.',
  'Return ONLY a JSON object: {"schemaVersion":"live2d-vision-observation/1","checks":[...],"identityAnchors":[...],"summary":"..."}.',
  'Each check uses exactly these keys: id, status, message, confidence, and optional evidence. Status is pass, warning, blocker, or needs_user.',
  'Report checks using only the twelve fixed ids: canvas.bounds, resolution.min, background.separability, color.separation, subject.count, layout.montage, pose.occlusion, body.range, expression.info, text.presence, props.risk, identity.anchors.',
  'Do not repeat an id, and do not report checks absent from the image.',
  'identityAnchors are short visual traits that must survive layer preparation. Never invent traits absent from the image.'
].join('\n')

const PLAN_SYSTEM_POLICY = [
  'You write a strict production specification for a Live2D layer-ready artwork.',
  'Return ONLY a JSON object: {"schemaVersion":"live2d-preparation-plan/1","target":{...},"identityAnchors":[...],"promptBlocks":[{"id":"...","category":"...","text":"...","locked":true}],"negativeRules":[...],"summary":"..."}.',
  'Keep the requested target exactly as supplied. Identity anchors and prompt blocks must come from the preparation document and audit evidence.',
  'Negative rules must forbid cropping, merged subjects, occluded limbs, low-contrast color merges, text, montage layouts, and complex props.',
  'Never include markdown fences or commentary outside the JSON object.'
].join('\n')

const READY_ART_SYSTEM_POLICY = [
  'You generate one layer-ready Live2D artwork candidate from a frozen preparation plan.',
  'Call image.generate exactly once with the plan hash from the plan section and count 1. Never request more than one candidate.',
  'Return ONLY a JSON object: {"schemaVersion":"live2d-ready-art-generation/1","candidates":[{"assetId":"...","width":0,"height":0}],"providerVersion":"..."}.',
  'The candidates array must contain exactly the single image returned by the tool.',
  'Do not describe the image in prose and do not call any other tool.'
].join('\n')

/** 脚本审计把来源资产从冻结快照注入唯一的工作流步骤，定义本身不保存动态资产 id。 */
export const live2dPreparationAuditScriptDefinition: AgentDefinition = {
  id: LIVE2D_PREPARATION_AUDIT_SCRIPT_ID,
  version: LIVE2D_PREPARATION_DEFINITION_VERSION,
  executionMode: 'tool_workflow',
  systemPolicy: AUDIT_SCRIPT_SYSTEM_POLICY,
  allowedTools: [IMAGE_INSPECT_TOOL_ID],
  outputSchema: scriptAuditResultSchema,
  proposalSchema: LIVE2D_PREPARATION_AUDIT_PROPOSAL_SCHEMA,
  ambiguityPolicy: 'fail_with_questions',
  projection: null,
  limits: {
    maxSteps: 1,
    maxWallTimeMs: 120_000,
    maxToolCalls: 1
  },
  toolWorkflow: [
    {
      toolId: IMAGE_INSPECT_TOOL_ID,
      inputFromSnapshot: (snapshot) => preparationAuditScriptInput(snapshot)
    }
  ]
}

/** 视觉审计和最少的确定性读取共享同一快照；生成能力不在白名单内。 */
export const live2dPreparationAuditModelDefinition: AgentDefinition = {
  id: LIVE2D_PREPARATION_AUDIT_MODEL_ID,
  version: LIVE2D_PREPARATION_DEFINITION_VERSION,
  executionMode: 'model',
  systemPolicy: AUDIT_MODEL_SYSTEM_POLICY,
  allowedTools: [IMAGE_INSPECT_TOOL_ID, IMAGE_OBSERVE_TOOL_ID],
  outputSchema: visionObservationSchema,
  proposalSchema: LIVE2D_PREPARATION_AUDIT_PROPOSAL_SCHEMA,
  ambiguityPolicy: 'fail_with_questions',
  projection: {
    id: LIVE2D_PREPARATION_AUDIT_MODEL_ID,
    version: LIVE2D_PREPARATION_DEFINITION_VERSION,
    project: ({ snapshot }) => auditProjection(snapshot)
  },
  limits: {
    maxSteps: 4,
    maxWallTimeMs: 600_000,
    maxToolCalls: 4,
    contextBudgetTokens: 64_000
  }
}

/** 规划只输出结构化规格，读取的是目标、准备文档摘要和最近一次审计摘要。 */
export const live2dPreparationPlanDefinition: AgentDefinition = {
  id: LIVE2D_PREPARATION_PLAN_ID,
  version: LIVE2D_PREPARATION_DEFINITION_VERSION,
  executionMode: 'model',
  systemPolicy: PLAN_SYSTEM_POLICY,
  allowedTools: [],
  outputSchema: preparationPlanOutputSchema,
  proposalSchema: LIVE2D_PREPARATION_PLAN_PROPOSAL_SCHEMA,
  ambiguityPolicy: 'fail_with_questions',
  projection: {
    id: LIVE2D_PREPARATION_PLAN_ID,
    version: LIVE2D_PREPARATION_DEFINITION_VERSION,
    project: ({ snapshot }) => planProjection(snapshot)
  },
  limits: {
    maxSteps: 2,
    maxWallTimeMs: 180_000,
    maxToolCalls: 0
  }
}

/** 生成运行只暴露外部生成工具；候选数量与计划 hash 由工具输入约束。 */
export const live2dPreparationReadyArtDefinition: AgentDefinition = {
  id: LIVE2D_PREPARATION_READY_ART_ID,
  version: LIVE2D_PREPARATION_DEFINITION_VERSION,
  executionMode: 'model',
  systemPolicy: READY_ART_SYSTEM_POLICY,
  allowedTools: [IMAGE_GENERATE_TOOL_ID],
  outputSchema: readyArtGenerationResultSchema,
  proposalSchema: LIVE2D_PREPARATION_READY_ART_PROPOSAL_SCHEMA,
  ambiguityPolicy: 'fail_with_questions',
  projection: {
    id: LIVE2D_PREPARATION_READY_ART_ID,
    version: LIVE2D_PREPARATION_DEFINITION_VERSION,
    project: ({ snapshot }) => readyArtProjection(snapshot)
  },
  limits: {
    maxSteps: 2,
    maxWallTimeMs: 900_000,
    maxToolCalls: 1,
    approvalTimeoutMs: 600_000
  }
}

export const live2dPreparationDefinitions: readonly AgentDefinition[] = [
  live2dPreparationAuditScriptDefinition,
  live2dPreparationAuditModelDefinition,
  live2dPreparationPlanDefinition,
  live2dPreparationReadyArtDefinition
]
