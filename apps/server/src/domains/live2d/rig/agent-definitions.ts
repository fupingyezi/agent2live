import { z } from 'zod'
import {
  LIVE2D_RIG_AGENT_PROPOSAL_SCHEMA,
  live2dRigAgentProposalSchema,
  live2dRigDocumentStateSchema,
  live2dLayerDocumentStateSchema,
  rigOperationsSchema,
  type RigOperation
} from '@agent2live/contracts'
import type { AgentDefinition, ContextProjection, ContextSection } from '@agent2live/agent-runtime'
import { RIG_PREVIEW_PROPOSALS_TOOL_ID, RIG_READ_STATE_TOOL_ID } from './agent-tools'

export const LIVE2D_RIG_OPTIMIZE_ID = 'live2d.rig.optimize'

export const LIVE2D_RIG_ANALYZE_ID = 'live2d.rig.analyze'

export const LIVE2D_RIG_EDIT_ID = 'live2d.rig.edit'

export const LIVE2D_RIG_VERIFY_ID = 'live2d.rig.verify'

export const LIVE2D_RIG_AGENT_DEFINITION_VERSION = '1.0.0'

export const LIVE2D_RIG_AGENT_WORKFLOW_NAME = 'live2d-rig-optimize'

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

const COORDINATOR_SYSTEM_POLICY = [
  'You are the Live2D rig optimization coordinator for one rig document.',
  'Work through the fixed workflow and dispatch children with orchestration.dispatch:',
  '1. Dispatch read-only live2d.rig.analyze children for rig, visual and layer-compatibility facts; at most two read-only children may run at once.',
  '2. Dispatch exactly one live2d.rig.edit child with writesCandidate=true; it produces typed rig operations.',
  '3. Dispatch 1-2 live2d.rig.verify validator children after the edit child; they render the isolated preview and report probe/visual verification evidence.',
  '4. Return the final proposal assembled from the typed operations and verifier evidence.',
  'Every dispatch context must repeat the frozen task keys: projectVersionId, documentId, documentKind=rig, intent, targetPartIds, baseRowVersion and baseContentHash.',
  'When dispatching validator children, include the proposed operations array in each dispatch context as operations.',
  'Reference only ids that exist in the rig index; define new parameter and part ids only through add_parameter and add_part typed operations, never invent layer ids, never change the binder state, and never accept the candidate yourself.',
  'Write evidence.summary in Simplified Chinese (zh-CN) for the user: 1-2 sentences describing what changed and the result. When blocked, state the concrete reason and the next action the user can take.',
  'If the concrete cause is missing or wrong layer pixels, return evidence.rootCause as {stage:"layers", layerIds:[...], summary:"...", region:"..."} and an empty operations array; otherwise omit rootCause.',
  'When blocked, operations may be empty; never invent placeholder operations.',
  'Return ONLY a JSON object: {"intent":"...","operations":[...],"evidence":{"summary":"...","previewAssetIds":["..."],"binderEvidence":{"needsRebind":false,"sourceLayerContentHash":"..."}}}.',
  'operations must use the typed rig operation schema: set_parameter, add_parameter, remove_parameter, set_part, add_part, remove_part, set_deformer or set_physics.'
].join('\n')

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

/** 协调者唯一持有派发能力；子定义只有读取与隔离预览工具。 */
export const live2dRigOptimizeDefinition: AgentDefinition = {
  id: LIVE2D_RIG_OPTIMIZE_ID,
  version: LIVE2D_RIG_AGENT_DEFINITION_VERSION,
  kind: 'coordinator',
  systemPolicy: COORDINATOR_SYSTEM_POLICY,
  allowedTools: ['orchestration.dispatch', ...RIG_READ_TOOLS],
  outputSchema: live2dRigAgentProposalSchema,
  proposalSchema: LIVE2D_RIG_AGENT_PROPOSAL_SCHEMA,
  ambiguityPolicy: 'fail_with_questions',
  projection: rigAgentProjection(LIVE2D_RIG_OPTIMIZE_ID, LIVE2D_RIG_AGENT_DEFINITION_VERSION),
  limits: {
    maxWallTimeMs: 900_000,
    contextBudgetTokens: 96_000,
    costBudget: { meter: 'tokens', limit: 500_000 }
  },
  orchestration: {
    name: LIVE2D_RIG_AGENT_WORKFLOW_NAME,
    allowedChildDefinitionIds: [LIVE2D_RIG_ANALYZE_ID, LIVE2D_RIG_EDIT_ID, LIVE2D_RIG_VERIFY_ID],
    nodeQuotas: { agent: 4, validator: 2 },
    maxDepth: 2,
    maxNodes: 10,
    maxConcurrentReadOnly: 2,
    stages: [
      { definitionId: LIVE2D_RIG_ANALYZE_ID, nodeType: 'agent', minCount: 1, maxCount: 3 },
      { definitionId: LIVE2D_RIG_EDIT_ID, nodeType: 'agent', minCount: 1, maxCount: 1 },
      { definitionId: LIVE2D_RIG_VERIFY_ID, nodeType: 'validator', minCount: 1, maxCount: 2 }
    ]
  },
  childFailurePolicy: 'fail_workflow'
}

export const live2dRigAnalyzeDefinition: AgentDefinition = {
  id: LIVE2D_RIG_ANALYZE_ID,
  version: LIVE2D_RIG_AGENT_DEFINITION_VERSION,
  kind: 'child',
  role: { nodeType: 'agent', writesCandidate: false },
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

export const live2dRigEditDefinition: AgentDefinition = {
  id: LIVE2D_RIG_EDIT_ID,
  version: LIVE2D_RIG_AGENT_DEFINITION_VERSION,
  kind: 'child',
  role: { nodeType: 'agent', writesCandidate: true },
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

export const live2dRigVerifyDefinition: AgentDefinition = {
  id: LIVE2D_RIG_VERIFY_ID,
  version: LIVE2D_RIG_AGENT_DEFINITION_VERSION,
  kind: 'child',
  role: { nodeType: 'validator', writesCandidate: false },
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
