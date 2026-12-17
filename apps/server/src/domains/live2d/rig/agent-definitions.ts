import { z } from 'zod'
import {
  LIVE2D_RIG_AGENT_PROPOSAL_SCHEMA,
  live2dRigAgentProposalSchema,
  live2dRigDocumentStateSchema,
  live2dLayerDocumentStateSchema,
  rigOperationsSchema,
  type RigOperation
} from '@agent2live/contracts'
import {
  AgentRuntimeError,
  type AgentDefinition,
  type ChildAgentDefinition,
  type ContextProjection,
  type ContextSection,
  type PipelineAgentDefinition,
  type PipelineChildResult,
  type PipelineContext
} from '@agent2live/agent-runtime'
import { RIG_PREVIEW_PROPOSALS_TOOL_ID, RIG_READ_STATE_TOOL_ID } from './agent-tools'

export const LIVE2D_RIG_OPTIMIZE_ID = 'live2d.rig.optimize'

export const LIVE2D_RIG_ANALYZE_ID = 'live2d.rig.analyze'

export const LIVE2D_RIG_EDIT_ID = 'live2d.rig.edit'

export const LIVE2D_RIG_VERIFY_ID = 'live2d.rig.verify'

export const LIVE2D_RIG_AGENT_DEFINITION_VERSION = '2.0.0'

export const LIVE2D_RIG_ANALYSIS_SCHEMA = 'live2d-rig-analysis/1'

export const LIVE2D_RIG_EDIT_SCHEMA = 'live2d-rig-edit/1'

export const LIVE2D_RIG_VERIFICATION_SCHEMA = 'live2d-rig-verification/1'

const NOT_AVAILABLE = '(none)'

const rigAnalysisFindingSchema = z
  .object({
    partId: z.string().min(1).max(64).optional(),
    parameterId: z.string().min(1).max(64).optional(),
    layerId: z.string().min(1).max(64).optional(),
    category: z.enum(['rig', 'visual', 'layer_compatibility', 'other']),
    detail: z.string().min(1).max(1000),
    confidence: z.number().min(0).max(1).optional()
  })
  .strict()

export const live2dRigAnalysisOutputSchema = z
  .object({
    schemaVersion: z.literal(LIVE2D_RIG_ANALYSIS_SCHEMA),
    findings: z.array(rigAnalysisFindingSchema).max(32),
    summary: z.string().min(1).max(2000)
  })
  .strict()

export type Live2DRigAnalysisOutput = z.infer<typeof live2dRigAnalysisOutputSchema>

const previewAssetIdsSchema = z.array(z.string().min(1).max(64)).max(16)

export const live2dRigEditOutputSchema = z
  .object({
    schemaVersion: z.literal(LIVE2D_RIG_EDIT_SCHEMA),
    operations: rigOperationsSchema,
    previewAssetIds: previewAssetIdsSchema,
    summary: z.string().min(1).max(2000)
  })
  .strict()

export type Live2DRigEditOutput = z.infer<typeof live2dRigEditOutputSchema>

export const live2dRigVerificationOutputSchema = z
  .object({
    schemaVersion: z.literal(LIVE2D_RIG_VERIFICATION_SCHEMA),
    passed: z.boolean(),
    checks: z
      .array(
        z
          .object({
            id: z.string().min(1).max(64),
            status: z.enum(['pass', 'fail', 'not_applicable']),
            message: z.string().max(500)
          })
          .strict()
      )
      .min(1)
      .max(16),
    previewAssetIds: previewAssetIdsSchema.optional(),
    summary: z.string().min(1).max(1000)
  })
  .strict()

export type Live2DRigVerificationOutput = z.infer<typeof live2dRigVerificationOutputSchema>

interface RigAgentSnapshotView {
  projectVersionId: string | null
  documentId: string | null
  documentKind: string | null
  intent: string | null
  targetPartIds: string[]
  baseRowVersion: number | null
  baseContentHash: string | null
  pendingOperations: RigOperation[] | null
  rigState: Record<string, unknown> | null
  layersState: Record<string, unknown> | null
  task: string | null
  label: string | null
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function integerOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
}

function stringsOf(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0)
}

function viewOf(snapshot: unknown): RigAgentSnapshotView {
  const record = recordOf(snapshot)
  const documents = record === null ? null : recordOf(record.documents)
  const rig = documents === null ? null : recordOf(documents.rig)
  const layers = documents === null ? null : recordOf(documents.layers)
  const pending = record === null ? null : rigOperationsSchema.safeParse(record.pendingRigOperations)
  return {
    projectVersionId: record === null ? null : stringOf(record.projectVersionId),
    documentId: record === null ? null : stringOf(record.documentId),
    documentKind: record === null ? null : stringOf(record.documentKind),
    intent: record === null ? null : stringOf(record.intent),
    targetPartIds: record === null ? [] : stringsOf(record.targetPartIds),
    baseRowVersion: record === null ? null : integerOf(record.baseRowVersion),
    baseContentHash: record === null ? null : stringOf(record.baseContentHash),
    pendingOperations: pending !== null && pending.success ? pending.data : null,
    rigState: rig === null ? null : recordOf(rig.state),
    layersState: layers === null ? null : recordOf(layers.state),
    task: record === null ? null : stringOf(record.task),
    label: record === null ? null : stringOf(record.label)
  }
}

function taskSection(view: RigAgentSnapshotView): ContextSection {
  return {
    id: 'task',
    kind: 'summary',
    text: [
      `intent=${view.intent ?? NOT_AVAILABLE}`,
      ...(view.task === null ? [] : [`task=${view.task}`]),
      ...(view.label === null ? [] : [`label=${view.label}`]),
      `documentId=${view.documentId ?? NOT_AVAILABLE} kind=${view.documentKind ?? NOT_AVAILABLE}`,
      `projectVersionId=${view.projectVersionId ?? NOT_AVAILABLE}`,
      `baseRowVersion=${view.baseRowVersion === null ? NOT_AVAILABLE : String(view.baseRowVersion)}`,
      `baseContentHash=${view.baseContentHash ?? NOT_AVAILABLE}`,
      `targetPartIds=${view.targetPartIds.length > 0 ? view.targetPartIds.join(', ') : NOT_AVAILABLE}`
    ].join('\n')
  }
}

function rigIndexSection(view: RigAgentSnapshotView): ContextSection {
  const parsed = view.rigState === null ? null : live2dRigDocumentStateSchema.safeParse(view.rigState)
  if (parsed === null || !parsed.success) {
    return { id: 'rig', kind: 'summary', text: 'rig=(no valid rig document)' }
  }
  const lines = [
    `needsRebind=${String(parsed.data.needsRebind)}`,
    `sourceLayerContentHash=${parsed.data.sourceLayerContentHash ?? NOT_AVAILABLE}`,
    `binderStateAssetId=${parsed.data.binderStateAssetId ?? NOT_AVAILABLE}`,
    `validationPassed=${String(parsed.data.validation.passed)}`,
    `deformerCount=${String(parsed.data.deformers.length)}`,
    `physicsPresent=${String(parsed.data.physics !== null)}`,
    ...parsed.data.parameters.map((parameter) =>
      [
        `parameter=${parameter.id}`,
        `min=${parameter.min}`,
        `max=${parameter.max}`,
        `default=${parameter.defaultValue}`
      ].join(' ')
    ),
    ...parsed.data.parts.map((part) =>
      [
        `part=${part.id}`,
        `layers=${part.layerIds.join(',')}`,
        `parent=${part.parentId ?? NOT_AVAILABLE}`
      ].join(' ')
    )
  ]
  return { id: 'rig', kind: 'summary', text: lines.join('\n') }
}

function layerCompatibilitySection(view: RigAgentSnapshotView): ContextSection {
  const rig = view.rigState === null ? null : live2dRigDocumentStateSchema.safeParse(view.rigState)
  const layers = view.layersState === null ? null : live2dLayerDocumentStateSchema.safeParse(view.layersState)
  if (rig === null || !rig.success || layers === null || !layers.success) {
    return { id: 'layers', kind: 'summary', text: 'layers=(no valid layer document)' }
  }
  const known = new Set(layers.data.items.map((item) => item.id))
  const referenced = [...new Set(rig.data.parts.flatMap((part) => part.layerIds))]
  const unknown = referenced.filter((layerId) => !known.has(layerId))
  return {
    id: 'layers',
    kind: 'summary',
    text: [
      `canvas=${layers.data.width}x${layers.data.height}`,
      `layers=${layers.data.items.map((item) => `${item.id}:${item.role}`).join(',')}`,
      `referenced=${referenced.join(',') || NOT_AVAILABLE}`,
      `unknown=${unknown.join(',') || NOT_AVAILABLE}`
    ].join('\n')
  }
}

function proposalSection(view: RigAgentSnapshotView): ContextSection | null {
  if (view.pendingOperations === null) return null
  return {
    id: 'proposal',
    kind: 'summary',
    text: JSON.stringify({ operations: view.pendingOperations })
  }
}

/** 每步上下文只含任务摘要、绑定索引、图层兼容性与待验证操作，不包含原 PSD 或完整状态 JSON。 */
function rigAgentProjection(id: string, version: string): ContextProjection {
  return {
    id,
    version,
    project({ snapshot }): ContextSection[] {
      const view = viewOf(snapshot)
      const proposal = proposalSection(view)
      return [
        taskSection(view),
        rigIndexSection(view),
        layerCompatibilitySection(view),
        ...(proposal === null ? [] : [proposal])
      ]
    }
  }
}

const ANALYZE_SYSTEM_POLICY = [
  'You are a read-only Live2D rig analyst.',
  'Use rig.read_state and rig.preview_proposals to gather facts about the frozen rig document, its parameters, parts and layer compatibility.',
  'Report only verifiable findings: parameter ranges, hierarchy cycles, binder drift and layer ownership. Never invent ids.',
  'Do not modify the document and never propose binder state changes.',
  'Return ONLY a JSON object: {"schemaVersion":"live2d-rig-analysis/1","findings":[{"partId":"...","parameterId":"...","layerId":"...","category":"rig|visual|layer_compatibility|other","detail":"...","confidence":0.0}],"summary":"..."}.'
].join('\n')

const EDIT_SYSTEM_POLICY = [
  'You are the Live2D rig editor for one rig document.',
  'Use rig.read_state to confirm ids and ranges, then author typed operations that stay inside the target parts; targetPartIds restricts part operations only (parameter, deformer and physics operations are document-wide). When the task lists no target parts, build the part structure from existing layer ids with add_part.',
  'Call rig.preview_proposals with the exact operations before answering; the isolated preview must render without errors.',
  'Operations must use ids from rig.read_state or define them with add_parameter and add_part, keep ranges ordered and never change the binder state.',
  'Return ONLY a JSON object: {"schemaVersion":"live2d-rig-edit/1","operations":[...],"previewAssetIds":["..."],"summary":"..."}.'
].join('\n')

const VERIFY_SYSTEM_POLICY = [
  'You are a read-only Live2D rig verifier.',
  'Check the proposed typed operations against the frozen rig index: ids, ranges, part hierarchy, target parts and layer ownership.',
  'Use rig.read_state and rig.preview_proposals as needed; a preview node must report the rendered asset ids.',
  'Do not modify the document, change the binder state or accept candidates.',
  'Return ONLY a JSON object: {"schemaVersion":"live2d-rig-verification/1","passed":true,"checks":[{"id":"...","status":"pass|fail|not_applicable","message":"..."}],"previewAssetIds":["..."],"summary":"..."}.'
].join('\n')

const RIG_READ_TOOLS = [RIG_READ_STATE_TOOL_ID, RIG_PREVIEW_PROPOSALS_TOOL_ID] as const

const RIG_ANALYSIS_SLOTS = [
  { slotId: 'analyze.rig', label: '绑定结构分析', focus: '参数范围、变形器层级与部件结构' },
  { slotId: 'analyze.layers', label: '层级兼容分析', focus: '部件图层归属、绑定漂移与 layer 兼容性' }
] as const

const RIG_VERIFY_SLOTS = [
  { slotId: 'verify.structure', label: '结构验证', focus: '参数范围、部件层级与目标部件范围' },
  { slotId: 'verify.visual', label: '预览验证', focus: '隔离预览渲染与视觉一致性' }
] as const

function rigFrozenContext(view: RigAgentSnapshotView): Record<string, unknown> {
  return {
    projectVersionId: view.projectVersionId,
    documentId: view.documentId,
    documentKind: view.documentKind,
    intent: view.intent,
    targetPartIds: view.targetPartIds,
    ...(view.baseRowVersion === null ? {} : { baseRowVersion: view.baseRowVersion }),
    ...(view.baseContentHash === null ? {} : { baseContentHash: view.baseContentHash })
  }
}

function rigChildPayload<T>(result: PipelineChildResult, schema: z.ZodType<T>): T | null {
  if (result.status !== 'completed' || result.result === null) return null
  const parsed = schema.safeParse(result.result.payload)
  return parsed.success ? parsed.data : null
}

function rigFailureDetails(
  stageId: string,
  result: PipelineChildResult,
  reason: string
): Record<string, unknown> {
  return {
    stageId,
    slotId: result.slotId,
    childRunId: result.childRunId,
    ...(result.errorCode === null ? {} : { errorCode: result.errorCode }),
    reason
  }
}

function rigRequireCompleted<T>(stageId: string, result: PipelineChildResult, schema: z.ZodType<T>): T {
  if (result.status !== 'completed') {
    throw new AgentRuntimeError(
      'AGENT_PIPELINE_FAILED',
      rigFailureDetails(stageId, result, `CHILD_${result.status.toUpperCase()}`)
    )
  }
  const payload = rigChildPayload(result, schema)
  if (payload === null) {
    throw new AgentRuntimeError(
      'AGENT_PIPELINE_FAILED',
      rigFailureDetails(stageId, result, 'CHILD_OUTPUT_INVALID')
    )
  }
  return payload
}

function rigAnalysisNotes(results: readonly PipelineChildResult[]): string {
  return results
    .map((result, index) => {
      const slot = RIG_ANALYSIS_SLOTS[index]
      const parsed = rigChildPayload(result, live2dRigAnalysisOutputSchema)
      if (slot === undefined) return result.slotId
      if (parsed === null) return `${slot.label}: ${result.slotId}`
      return `${slot.label}: ${parsed.summary}; findings=${JSON.stringify(parsed.findings).slice(0, 1500)}`
    })
    .join('\n')
}

function rigBinderEvidenceOf(view: RigAgentSnapshotView): Record<string, unknown> {
  const parsed = view.rigState === null ? null : live2dRigDocumentStateSchema.safeParse(view.rigState)
  if (parsed === null || !parsed.success) return { needsRebind: false }
  return {
    needsRebind: parsed.data.needsRebind,
    ...(parsed.data.sourceLayerContentHash === null
      ? {}
      : { sourceLayerContentHash: parsed.data.sourceLayerContentHash })
  }
}

/** 固定阶段顺序由运行时执行：分析并发、编辑串行、编辑产生操作后才进入验证。 */
async function runRigOptimizePipeline(ctx: PipelineContext): Promise<unknown> {
  const view = viewOf(ctx.snapshot)
  const frozen = rigFrozenContext(view)
  const analyses = await ctx.stage('analyze', async () =>
    Promise.all(
      RIG_ANALYSIS_SLOTS.map((slot) =>
        ctx.runAgent(slot.slotId, {
          definitionId: LIVE2D_RIG_ANALYZE_ID,
          definitionVersion: LIVE2D_RIG_AGENT_DEFINITION_VERSION,
          task: `${slot.label}：${slot.focus}。目标部件：${view.targetPartIds.join(', ') || '全部'}。`,
          context: frozen,
          label: slot.label
        })
      )
    )
  )
  for (const result of analyses) rigRequireCompleted('analyze', result, live2dRigAnalysisOutputSchema)
  const analysisNotes = rigAnalysisNotes(analyses)
  const editResult = await ctx.stage('edit', () =>
    ctx.runAgent('edit.author', {
      definitionId: LIVE2D_RIG_EDIT_ID,
      definitionVersion: LIVE2D_RIG_AGENT_DEFINITION_VERSION,
      task: `生成类型化绑定操作候选。用户意图：${view.intent ?? ''}。\n分析结果：\n${analysisNotes}`,
      context: frozen,
      label: '绑定编辑'
    })
  )
  const editOutput = rigRequireCompleted('edit', editResult, live2dRigEditOutputSchema)
  let verifyResults: PipelineChildResult[] = []
  if (editOutput.operations.length > 0) {
    verifyResults = await ctx.stage('verify', async () =>
      Promise.all(
        RIG_VERIFY_SLOTS.map((slot) =>
          ctx.runAgent(slot.slotId, {
            definitionId: LIVE2D_RIG_VERIFY_ID,
            definitionVersion: LIVE2D_RIG_AGENT_DEFINITION_VERSION,
            task: `${slot.label}：${slot.focus}。待验证操作数：${editOutput.operations.length}。`,
            context: { ...frozen, operations: editOutput.operations },
            label: slot.label
          })
        )
      )
    )
    for (const result of verifyResults) {
      const verification = rigRequireCompleted('verify', result, live2dRigVerificationOutputSchema)
      if (!verification.passed) {
        throw new AgentRuntimeError(
          'AGENT_PIPELINE_FAILED',
          rigFailureDetails('verify', result, 'VERIFICATION_NOT_PASSED')
        )
      }
    }
  }
  const accepted = editOutput.operations.length > 0
  return {
    intent: view.intent ?? '',
    operations: editOutput.operations,
    evidence: {
      summary: (accepted
        ? `已完成绑定优化并通过验证：${editOutput.summary}`
        : `绑定编辑未生成可应用改动：${editOutput.summary}`
      ).slice(0, 2000),
      previewAssetIds: editOutput.previewAssetIds,
      binderEvidence: rigBinderEvidenceOf(view)
    }
  }
}

/** pipeline 只持有控制流；读取与隔离预览能力全部留在分析、编辑与验证子定义中。 */
export const live2dRigOptimizeDefinition: PipelineAgentDefinition = {
  id: LIVE2D_RIG_OPTIMIZE_ID,
  version: LIVE2D_RIG_AGENT_DEFINITION_VERSION,
  kind: 'pipeline',
  outputSchema: live2dRigAgentProposalSchema,
  proposalSchema: LIVE2D_RIG_AGENT_PROPOSAL_SCHEMA,
  limits: {
    maxWallTimeMs: 900_000,
    tokenBudget: 500_000
  },
  allowedChildren: [
    { definitionId: LIVE2D_RIG_ANALYZE_ID, definitionVersion: LIVE2D_RIG_AGENT_DEFINITION_VERSION },
    { definitionId: LIVE2D_RIG_EDIT_ID, definitionVersion: LIVE2D_RIG_AGENT_DEFINITION_VERSION },
    { definitionId: LIVE2D_RIG_VERIFY_ID, definitionVersion: LIVE2D_RIG_AGENT_DEFINITION_VERSION }
  ],
  pipeline: runRigOptimizePipeline
}

export const live2dRigAnalyzeDefinition: ChildAgentDefinition = {
  id: LIVE2D_RIG_ANALYZE_ID,
  version: LIVE2D_RIG_AGENT_DEFINITION_VERSION,
  kind: 'child',
  systemPolicy: ANALYZE_SYSTEM_POLICY,
  allowedTools: [...RIG_READ_TOOLS],
  outputSchema: live2dRigAnalysisOutputSchema,
  proposalSchema: LIVE2D_RIG_ANALYSIS_SCHEMA,
  ambiguityPolicy: 'fail_with_questions',
  projection: rigAgentProjection(LIVE2D_RIG_ANALYZE_ID, LIVE2D_RIG_AGENT_DEFINITION_VERSION),
  limits: {
    maxWallTimeMs: 180_000,
    contextBudgetTokens: 64_000
  }
}

export const live2dRigEditDefinition: ChildAgentDefinition = {
  id: LIVE2D_RIG_EDIT_ID,
  version: LIVE2D_RIG_AGENT_DEFINITION_VERSION,
  kind: 'child',
  systemPolicy: EDIT_SYSTEM_POLICY,
  allowedTools: [...RIG_READ_TOOLS],
  outputSchema: live2dRigEditOutputSchema,
  proposalSchema: LIVE2D_RIG_EDIT_SCHEMA,
  ambiguityPolicy: 'fail_with_questions',
  projection: rigAgentProjection(LIVE2D_RIG_EDIT_ID, LIVE2D_RIG_AGENT_DEFINITION_VERSION),
  limits: {
    maxWallTimeMs: 300_000,
    contextBudgetTokens: 80_000
  }
}

export const live2dRigVerifyDefinition: ChildAgentDefinition = {
  id: LIVE2D_RIG_VERIFY_ID,
  version: LIVE2D_RIG_AGENT_DEFINITION_VERSION,
  kind: 'child',
  systemPolicy: VERIFY_SYSTEM_POLICY,
  allowedTools: [...RIG_READ_TOOLS],
  outputSchema: live2dRigVerificationOutputSchema,
  proposalSchema: LIVE2D_RIG_VERIFICATION_SCHEMA,
  ambiguityPolicy: 'fail_with_questions',
  projection: rigAgentProjection(LIVE2D_RIG_VERIFY_ID, LIVE2D_RIG_AGENT_DEFINITION_VERSION),
  limits: {
    maxWallTimeMs: 180_000,
    contextBudgetTokens: 64_000
  }
}

export const live2dRigAgentDefinitions: readonly AgentDefinition[] = [
  live2dRigOptimizeDefinition,
  live2dRigAnalyzeDefinition,
  live2dRigEditDefinition,
  live2dRigVerifyDefinition
]
