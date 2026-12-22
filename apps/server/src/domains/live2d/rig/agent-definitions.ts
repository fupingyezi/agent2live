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
import { CALCULATOR_ID, UTILITIES_SERVER_ID } from '../../../application/tools/basic-tools'
import { RIG_PREVIEW_PROPOSALS_TOOL_ID, RIG_READ_STATE_TOOL_ID } from './agent-tools'

export const LIVE2D_RIG_OPTIMIZE_ID = 'live2d.rig.optimize'

export const LIVE2D_RIG_AGENT_DEFINITION_VERSION = '3.1.0'

export const RIG_OPTIMIZE_TOOL_IDS = [
  CALCULATOR_ID,
  RIG_READ_STATE_TOOL_ID,
  RIG_PREVIEW_PROPOSALS_TOOL_ID,
  RIG_VALIDATE_TOOL_ID,
  'artifact.read'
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

export function viewOf(snapshot: unknown): RigAgentSnapshotView {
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
  'Your mcp.psd2live.* tools share one private copy of this project throughout this run. Use the complete MCP operation catalog for rig edits. Discover operations with workspace_list_operations, inspect exact request schemas with workspace_get_operation, then call the published tool or workspace_call with operation and request. Read workspace_overview for current state, refresh it after writes, use wait_ms only for job-backed operations, and check for errors and job completion. Use relative workspace paths. The source archive is source.psd2live.',
  'To propose the edited MCP project, use operations=[{"type":"psd2live_workspace"}] for validation, preview and the final proposal. Optionally include poses as an array of parameter-value maps on that operation. Preview after the last change. This captures the project directly. Do not restate native edits as shortcut operations.',
  'For simple changes from the original project, independent shortcuts are add_parameter {parameter:{id,min,max,defaultValue}}, set_parameter {parameterId,min?,max?,defaultValue?}, translate_axis {parameterId,target,value,delta:[dx,dy]}, or bind_mesh {targets:["mesh:<id>"],parent:"warp:<id>"}. Each operation has a type field. Use exact warp: targets from rig.read_state deformers. For visible motion, use translate_axis at a non-default value in range. Deltas are normalized, positive right/down. Use small offsets. Creating or changing a parameter alone does not author motion.',
  'For a prop following a hand, inspect rig.read_state meshes (bounds are left,top,right,bottom pixels) and deformer ancestry. Identify the supporting hand by location. Use bind_mesh for all relevant prop meshes with the exact warp: or rotation: parent of that hand. This changes inherited motion, preserves default canvas placement and replaces the previous parent. Part folders do not drive motion. Do not move the other hand unless requested.',
  'If retaining distinct parents is important, translate their separate warps at the same parameter and value, avoiding double motion on descendants. Check the preview. Reparenting alone can use an existing axis. Do not invent new motion or claim visible movement without evidence. Use selected parts to guide target choice.',
  'AI cannot change binder state: never emit set_binder_state, change needsRebind, sourceLayerContentHash or binderStateAssetId; those fields are owned by the user.',
  'Call rig.validate with the exact operations to inspect structured issues. Fix every block issue; handle warnings if they matter, or explain deliberate warnings in the summary.',
  'Call rig.preview_proposals with the exact operations before answering; the isolated preview must render. Treat preview or validation tool errors as feedback and adjust the operations or return an evidence-based empty result.',
  'If the real cause is layer pixels or missing source layers, do not fake a rig fix: return operations=[] and set evidence.rootCause to {"stage":"layers","layerIds":[...],"summary":"...","region":"..."} describing the layer problem.',
  'Copy the original user request into intent. Describe a successful preview as a proposed edit awaiting user acceptance, never as already applied. Do not ask for confirmation in chat. Use evidence.summary for user-facing zh-CN conclusions. evidence.rootCause.summary is also user-facing: describe the layer problem in plain zh-CN without ids; keep layerIds, region and stage in their own fields. When provided, region is a short zh-CN location description such as 刘海与左眼之间, not coordinates or ids.',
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
  mcpServers: ['psd2live', UTILITIES_SERVER_ID],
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
