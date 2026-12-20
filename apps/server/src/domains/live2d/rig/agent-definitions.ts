import {
  LIVE2D_RIG_AGENT_PROPOSAL_SCHEMA,
  RIG_VALIDATE_TOOL_ID,
  live2dLayerDocumentStateSchema,
  live2dRigAgentProposalSchema,
  live2dRigDocumentStateSchema,
  rigOperationsSchema,
  type RigOperation
} from '@agent2live/contracts'
import {
  USER_FACING_CONCLUSION_GUIDELINES,
  type AgentDefinition,
  type ContextProjection,
  type ContextSection,
  type SingleAgentDefinition
} from '@agent2live/agent-runtime'
import { RIG_PREVIEW_PROPOSALS_TOOL_ID, RIG_READ_STATE_TOOL_ID } from './agent-tools'

export const LIVE2D_RIG_OPTIMIZE_ID = 'live2d.rig.optimize'

export const LIVE2D_RIG_AGENT_DEFINITION_VERSION = '3.0.0'

export const RIG_OPTIMIZE_TOOL_IDS = [
  RIG_READ_STATE_TOOL_ID,
  RIG_PREVIEW_PROPOSALS_TOOL_ID,
  RIG_VALIDATE_TOOL_ID
] as const

const NOT_AVAILABLE = '(none)'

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

/** 每步上下文只含任务摘要、绑定索引、图层兼容性与候选操作，不包含原 PSD 或完整状态 JSON。 */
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

const RIG_OPTIMIZE_SYSTEM_PROMPT = [
  'You are the Live2D rig editor agent for one frozen rig document.',
  'Use rig.read_state to confirm parameters, parts, layers and binder dependency facts. Never invent ids, layer ids or ranges.',
  'Author typed RigOperations: add, set or remove parameters and parts, and adjust deformers or physics when needed. Target part ids guide part operations; parameter, deformer and physics operations are document-wide. Prefer keeping part edits within the target parts.',
  'AI cannot change binder state: never emit set_binder_state, change needsRebind, sourceLayerContentHash or binderStateAssetId; those fields are owned by the user.',
  'Call rig.validate with the exact operations to inspect structured issues. Fix every block issue; handle warnings if they matter, or explain deliberate warnings in the summary.',
  'Call rig.preview_proposals with the exact operations before answering; the isolated preview must render. Treat preview or validation tool errors as feedback and adjust the operations or return an evidence-based empty result.',
  'If the real cause is layer pixels, layer ownership or missing layers, do not fake a rig fix: return operations=[] and set evidence.rootCause to {"stage":"layers","layerIds":[...],"summary":"...","region":"..."} describing the layer problem.',
  'intent and evidence.summary are user-facing zh-CN conclusions. evidence.rootCause.summary is also user-facing: describe the layer problem in plain zh-CN without ids; keep layerIds, region and stage in their own fields. When provided, region is a short zh-CN location description such as 刘海与左眼之间, not coordinates or ids.',
  'Do not write the rig document directly, accept candidates or return markdown. Return ONLY one JSON object matching the proposal contract: {"intent":"...","operations":[...],"evidence":{"summary":"...","previewAssetIds":["..."],"rootCause":...}}.',
  'Return operations=[] with an evidence-based summary only when no safe applicable change can be produced; evidence.summary must then say what could not be done, why in user terms, and what to try next.',
  '',
  USER_FACING_CONCLUSION_GUIDELINES
].join('\n')

const RIG_OPTIMIZE_MAX_OUTPUT_TOKENS = 32_768

export const live2dRigOptimizeDefinition: SingleAgentDefinition = {
  id: LIVE2D_RIG_OPTIMIZE_ID,
  version: LIVE2D_RIG_AGENT_DEFINITION_VERSION,
  kind: 'single',
  systemPrompt: RIG_OPTIMIZE_SYSTEM_PROMPT,
  allowedTools: [...RIG_OPTIMIZE_TOOL_IDS],
  outputSchema: live2dRigAgentProposalSchema,
  proposalSchema: LIVE2D_RIG_AGENT_PROPOSAL_SCHEMA,
  ambiguityHandling: 'fail_with_questions',
  projection: rigAgentProjection(LIVE2D_RIG_OPTIMIZE_ID, LIVE2D_RIG_AGENT_DEFINITION_VERSION),
  limits: {
    tokenBudget: 500_000,
    maxOutputTokens: RIG_OPTIMIZE_MAX_OUTPUT_TOKENS
  }
}

export const live2dRigAgentDefinitions: readonly AgentDefinition[] = [live2dRigOptimizeDefinition]
