import { z } from 'zod'
import {
  LIVE2D_LAYER_AGENT_PROPOSAL_SCHEMA,
  layerOperationsSchema,
  live2dLayerAgentProposalSchema,
  live2dLayerDocumentStateSchema,
  type LayerOperation
} from '@agent2live/contracts'
import type { AgentDefinition, ContextProjection, ContextSection } from '@agent2live/agent-runtime'
import {
  LAYER_ASSET_GENERATE_TOOL_ID,
  LAYER_DOCUMENT_READ_TOOL_ID,
  LAYER_PREVIEW_TOOL_ID,
  LAYER_SELECTION_INSPECT_TOOL_ID
} from './layer-agent-tools'

export const LIVE2D_LAYERS_OPTIMIZE_ID = 'live2d.layers.optimize'

export const LIVE2D_LAYERS_ANALYZE_ID = 'live2d.layers.analyze'

export const LIVE2D_LAYERS_SCRIPT_ID = 'live2d.layers.script'

export const LIVE2D_LAYERS_VERIFY_ID = 'live2d.layers.verify'

export const LIVE2D_LAYERS_AGENT_DEFINITION_VERSION = '1.0.0'

export const LIVE2D_LAYER_AGENT_WORKFLOW_NAME = 'live2d-layer-optimize'

export const LIVE2D_LAYER_AGENT_SKILL_ID = 'psd-layer-canvas-assistant'

export const LIVE2D_LAYER_AGENT_SKILL_VERSION = '1.0.0'

export const LIVE2D_LAYERS_ANALYSIS_PROPOSAL_SCHEMA = 'live2d-layer-analysis/1'

export const LIVE2D_LAYERS_SCRIPT_PROPOSAL_SCHEMA = 'live2d-layer-script/1'

export const LIVE2D_LAYERS_VERIFICATION_PROPOSAL_SCHEMA = 'live2d-layer-verification/1'

export const SANDBOX_EXECUTE_SCRIPT_TOOL_ID = 'sandbox.execute_script'

export const SKILL_READ_REFERENCE_TOOL_ID = 'skill.read_reference'

export const SKILL_READ_INSTRUCTIONS_TOOL_ID = 'skill.read_instructions'

/** 脚本子定义可用的工具集与打包 Skill 清单声明的工具逐项一致。 */
export const LAYER_SCRIPT_TOOL_IDS = [
  SKILL_READ_INSTRUCTIONS_TOOL_ID,
  SKILL_READ_REFERENCE_TOOL_ID,
  LAYER_DOCUMENT_READ_TOOL_ID,
  LAYER_SELECTION_INSPECT_TOOL_ID,
  LAYER_PREVIEW_TOOL_ID,
  LAYER_ASSET_GENERATE_TOOL_ID,
  SANDBOX_EXECUTE_SCRIPT_TOOL_ID
] as const

const analysisFindingSchema = z
  .object({
    layerId: z.string().min(1).max(64).optional(),
    category: z.enum(['layer', 'visual', 'selection', 'other']),
    detail: z.string().min(1).max(1000),
    confidence: z.number().min(0).max(1).optional()
  })
  .strict()

export const live2dLayerAnalysisOutputSchema = z
  .object({
    schemaVersion: z.literal(LIVE2D_LAYERS_ANALYSIS_PROPOSAL_SCHEMA),
    findings: z.array(analysisFindingSchema).max(32),
    summary: z.string().min(1).max(2000)
  })
  .strict()

export type Live2DLayerAnalysisOutput = z.infer<typeof live2dLayerAnalysisOutputSchema>

export const live2dLayerScriptOutputSchema = z
  .object({
    schemaVersion: z.literal(LIVE2D_LAYERS_SCRIPT_PROPOSAL_SCHEMA),
    operations: layerOperationsSchema,
    previewAssetIds: z.array(z.string().min(1).max(64)).max(8),
    sandboxRunId: z.string().min(1).max(64).optional(),
    summary: z.string().min(1).max(2000)
  })
  .strict()

export type Live2DLayerScriptOutput = z.infer<typeof live2dLayerScriptOutputSchema>

export const live2dLayerVerificationOutputSchema = z
  .object({
    schemaVersion: z.literal(LIVE2D_LAYERS_VERIFICATION_PROPOSAL_SCHEMA),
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
    summary: z.string().min(1).max(1000)
  })
  .strict()

export type Live2DLayerVerificationOutput = z.infer<typeof live2dLayerVerificationOutputSchema>

const NOT_AVAILABLE = '(none)'

const MAX_SAMPLE_LAYERS = 6

interface LayerAgentSnapshotView {
  projectVersionId: string | null
  documentId: string | null
  documentKind: string | null
  intent: string | null
  selectionMaskAssetId: string | null
  targetLayerIds: string[]
  baseRowVersion: number | null
  baseContentHash: string | null
  pendingOperations: LayerOperation[] | null
  layersState: Record<string, unknown> | null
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

function viewOf(snapshot: unknown): LayerAgentSnapshotView {
  const record = recordOf(snapshot)
  const documents = record === null ? null : recordOf(record.documents)
  const layers = documents === null ? null : recordOf(documents.layers)
  const pending = record === null ? null : layerOperationsSchema.safeParse(record.pendingOperations)
  return {
    projectVersionId: record === null ? null : stringOf(record.projectVersionId),
    documentId: record === null ? null : stringOf(record.documentId),
    documentKind: record === null ? null : stringOf(record.documentKind),
    intent: record === null ? null : stringOf(record.intent),
    selectionMaskAssetId: record === null ? null : stringOf(record.selectionMaskAssetId),
    targetLayerIds: record === null ? [] : stringsOf(record.targetLayerIds),
    baseRowVersion: record === null ? null : integerOf(record.baseRowVersion),
    baseContentHash: record === null ? null : stringOf(record.baseContentHash),
    pendingOperations: pending !== null && pending.success ? pending.data : null,
    layersState: layers === null ? null : recordOf(layers.state)
  }
}

function taskSection(view: LayerAgentSnapshotView): ContextSection {
  return {
    id: 'task',
    kind: 'summary',
    text: [
      `intent=${view.intent ?? NOT_AVAILABLE}`,
      `documentId=${view.documentId ?? NOT_AVAILABLE} kind=${view.documentKind ?? NOT_AVAILABLE}`,
      `projectVersionId=${view.projectVersionId ?? NOT_AVAILABLE}`,
      `baseRowVersion=${view.baseRowVersion === null ? NOT_AVAILABLE : String(view.baseRowVersion)}`,
      `baseContentHash=${view.baseContentHash ?? NOT_AVAILABLE}`,
      `targetLayerIds=${view.targetLayerIds.length > 0 ? view.targetLayerIds.join(', ') : NOT_AVAILABLE}`,
      `selectionMaskAssetId=${view.selectionMaskAssetId ?? NOT_AVAILABLE}`
    ].join('\n')
  }
}

function layerIndexSection(view: LayerAgentSnapshotView): ContextSection {
  const parsed = view.layersState === null ? null : live2dLayerDocumentStateSchema.safeParse(view.layersState)
  if (parsed === null || !parsed.success) {
    return { id: 'layers', kind: 'summary', text: 'layers=(no valid layer document)' }
  }
  const lines = [
    `canvas=${parsed.data.width}x${parsed.data.height}`,
    `validationPassed=${String(parsed.data.validation.passed)}`,
    ...parsed.data.items.map((item) =>
      [
        `layer=${item.id}`,
        `name=${item.name}`,
        `role=${item.role}`,
        `bbox=${item.bbox.join(',')}`,
        `visible=${String(item.visible)}`,
        `opacity=${item.opacity}`,
        `locked=${String(item.locked)}`,
        `blend=${item.blendMode}`
      ].join(' ')
    )
  ]
  return { id: 'layers', kind: 'summary', text: lines.join('\n') }
}

function proposalSection(view: LayerAgentSnapshotView): ContextSection | null {
  if (view.pendingOperations === null) return null
  return {
    id: 'proposal',
    kind: 'summary',
    text: JSON.stringify({ operations: view.pendingOperations })
  }
}

function sampleSection(view: LayerAgentSnapshotView): ContextSection {
  const parsed = view.layersState === null ? null : live2dLayerDocumentStateSchema.safeParse(view.layersState)
  const byId = new Map(
    parsed !== null && parsed.success ? parsed.data.items.map((item) => [item.id, item]) : []
  )
  const media: Array<{ assetId: string; mimeType: 'image/png' }> = []
  const lines: string[] = []
  const seen = new Set<string>()
  for (const layerId of view.targetLayerIds.slice(0, MAX_SAMPLE_LAYERS)) {
    const item = byId.get(layerId)
    if (item === undefined || seen.has(item.previewAssetId)) continue
    seen.add(item.previewAssetId)
    media.push({ assetId: item.previewAssetId, mimeType: 'image/png' })
    lines.push(`- layer=${item.id} thumbnail=${item.previewAssetId}`)
  }
  if (view.selectionMaskAssetId !== null && !seen.has(view.selectionMaskAssetId)) {
    media.push({ assetId: view.selectionMaskAssetId, mimeType: 'image/png' })
    lines.push(`- selection=${view.selectionMaskAssetId}`)
  }
  return {
    id: 'samples',
    kind: 'sampled',
    text: lines.length > 0 ? lines.join('\n') : NOT_AVAILABLE,
    ...(media.length > 0 ? { media } : {})
  }
}

/** 每步上下文只含任务摘要、图层索引、待验证操作与目标层缩略图，不包含完整 PSD 或文档 JSON。 */
function layerAgentProjection(id: string, version: string): ContextProjection {
  return {
    id,
    version,
    project({ snapshot }): ContextSection[] {
      const view = viewOf(snapshot)
      const proposal = proposalSection(view)
      return [
        taskSection(view),
        layerIndexSection(view),
        ...(proposal === null ? [] : [proposal]),
        sampleSection(view)
      ]
    }
  }
}

const COORDINATOR_SYSTEM_POLICY = [
  'You are the Live2D layer optimization coordinator for one layers document.',
  'Dispatch children with orchestration.dispatch, following the declared workflow stages.',
  'Use read-only analysts to establish layer structure, visual evidence and selection coverage.',
  'Then use exactly one script author with writesCandidate=true, followed by validators for deterministic and visual verification.',
  'Return the final proposal assembled from the script operations and verifier evidence.',
  'Every dispatch context must repeat the frozen task keys: projectVersionId, documentId, documentKind, intent, selectionMaskAssetId, targetLayerIds, baseRowVersion and baseContentHash.',
  'Never send the whole PSD or the raw document state to any model; only thumbnails, the selection mask and the layer index are available.',
  'The intent must be restated exactly. Never modify locked layers and never accept the candidate yourself.',
  'Return ONLY a JSON object: {"intent":"...","operations":[...],"evidence":{"summary":"...","previewAssetIds":["..."],"sandboxRunId":"..."}}.',
  'operations must use the declarative layer operation schema; previewAssetIds must come from live2d.layers.script evidence.'
].join('\n')

const ANALYZE_SYSTEM_POLICY = [
  'You are a read-only Live2D layer analyst.',
  'Use document.read, selection.inspect and layer.preview to gather facts about the frozen layer document, the user selection and the target layers.',
  'Report only verifiable findings: layer structure, occlusion, alpha edges and selection coverage. Never invent layer ids or asset ids.',
  'Do not write pixels, call the sandbox or modify the document.',
  'Return ONLY a JSON object: {"schemaVersion":"live2d-layer-analysis/1","findings":[{"layerId":"...","category":"layer|visual|selection|other","detail":"...","confidence":0.0}],"summary":"..."}.'
].join('\n')

const SCRIPT_SYSTEM_POLICY = [
  'You are the Live2D layer script author for one layers document.',
  'Follow the bound layer skill: keep the user selection, pinned constraints and locked layers unchanged.',
  'Call sandbox.execute_script exactly once with the smallest inputs: only selected crops, layer thumbnails and the selection mask; never the whole PSD.',
  'The script must not use the network, child processes or package installation, and must only write files under its output directory.',
  'After the sandbox run, call layer.preview with your declarative operations and return the preview asset ids as evidence.',
  'If the script run or deterministic verification fails, stop after one evidence-based revision; a second failure must be reported.',
  'Return ONLY a JSON object: {"schemaVersion":"live2d-layer-script/1","operations":[...],"previewAssetIds":["..."],"sandboxRunId":"...","summary":"..."}.'
].join('\n')

const VERIFY_SYSTEM_POLICY = [
  'You are a read-only Live2D layer verifier.',
  'Check the proposed declarative operations against the frozen document: layer ids, locked layers, selection bounds, expected preview ids and sandbox evidence.',
  'Use document.read, selection.inspect and layer.preview as needed; deterministic checks must not rely on OCR alone.',
  'Do not modify the document, write pixels or accept candidates.',
  'Return ONLY a JSON object: {"schemaVersion":"live2d-layer-verification/1","passed":true,"checks":[{"id":"...","status":"pass|fail|not_applicable","message":"..."}],"summary":"..."}.'
].join('\n')

/** 协调者只暴露派发与只读/预览工具；沙箱与生成能力只出现在脚本子定义中。 */
export const live2dLayerOptimizeDefinition: AgentDefinition = {
  id: LIVE2D_LAYERS_OPTIMIZE_ID,
  version: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
  executionMode: 'model',
  systemPolicy: COORDINATOR_SYSTEM_POLICY,
  allowedTools: [
    'orchestration.dispatch',
    'agent.tool_result.read',
    LAYER_DOCUMENT_READ_TOOL_ID,
    LAYER_SELECTION_INSPECT_TOOL_ID,
    LAYER_PREVIEW_TOOL_ID
  ],
  outputSchema: live2dLayerAgentProposalSchema,
  proposalSchema: LIVE2D_LAYER_AGENT_PROPOSAL_SCHEMA,
  ambiguityPolicy: 'fail_with_questions',
  projection: layerAgentProjection(LIVE2D_LAYERS_OPTIMIZE_ID, LIVE2D_LAYERS_AGENT_DEFINITION_VERSION),
  limits: {
    maxSteps: 8,
    maxWallTimeMs: 900_000,
    maxToolCalls: 24,
    contextBudgetTokens: 96_000,
    costBudget: { meter: 'tokens', limit: 500_000 }
  },
  orchestration: {
    name: LIVE2D_LAYER_AGENT_WORKFLOW_NAME,
    // 工作流只有分析、脚本与验证三种子定义；导入/分解或其它领域的定义不能经派发触达。
    allowedChildDefinitionIds: [LIVE2D_LAYERS_ANALYZE_ID, LIVE2D_LAYERS_SCRIPT_ID, LIVE2D_LAYERS_VERIFY_ID],
    nodeQuotas: { agent: 4, validator: 2 },
    maxDepth: 3,
    maxNodes: 10,
    maxConcurrentReadOnly: 3,
    stages: [
      { definitionId: LIVE2D_LAYERS_ANALYZE_ID, nodeType: 'agent', minCount: 3, maxCount: 3 },
      { definitionId: LIVE2D_LAYERS_SCRIPT_ID, nodeType: 'agent', minCount: 1, maxCount: 1 },
      { definitionId: LIVE2D_LAYERS_VERIFY_ID, nodeType: 'validator', minCount: 2, maxCount: 2 }
    ]
  },
  childFailurePolicy: 'fail_workflow'
}

const ANALYZE_TOOLS = [
  LAYER_DOCUMENT_READ_TOOL_ID,
  LAYER_SELECTION_INSPECT_TOOL_ID,
  LAYER_PREVIEW_TOOL_ID
] as const

/** 分析、脚本与验证子定义都不再声明编排，工作流只有一层派发。 */
export const live2dLayerAnalyzeDefinition: AgentDefinition = {
  id: LIVE2D_LAYERS_ANALYZE_ID,
  version: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
  executionMode: 'model',
  systemPolicy: ANALYZE_SYSTEM_POLICY,
  allowedTools: [...ANALYZE_TOOLS],
  outputSchema: live2dLayerAnalysisOutputSchema,
  proposalSchema: LIVE2D_LAYERS_ANALYSIS_PROPOSAL_SCHEMA,
  ambiguityPolicy: 'fail_with_questions',
  projection: layerAgentProjection(LIVE2D_LAYERS_ANALYZE_ID, LIVE2D_LAYERS_AGENT_DEFINITION_VERSION),
  limits: {
    maxSteps: 3,
    maxWallTimeMs: 180_000,
    maxToolCalls: 4,
    contextBudgetTokens: 64_000
  }
}

export const live2dLayerScriptDefinition: AgentDefinition = {
  id: LIVE2D_LAYERS_SCRIPT_ID,
  version: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
  executionMode: 'model',
  systemPolicy: SCRIPT_SYSTEM_POLICY,
  allowedTools: [...LAYER_SCRIPT_TOOL_IDS],
  outputSchema: live2dLayerScriptOutputSchema,
  proposalSchema: LIVE2D_LAYERS_SCRIPT_PROPOSAL_SCHEMA,
  ambiguityPolicy: 'fail_with_questions',
  skills: [{ id: LIVE2D_LAYER_AGENT_SKILL_ID, version: LIVE2D_LAYER_AGENT_SKILL_VERSION }],
  skillsRequired: true,
  projection: layerAgentProjection(LIVE2D_LAYERS_SCRIPT_ID, LIVE2D_LAYERS_AGENT_DEFINITION_VERSION),
  limits: {
    maxSteps: 4,
    maxWallTimeMs: 300_000,
    maxToolCalls: 4,
    contextBudgetTokens: 80_000,
    approvalTimeoutMs: 600_000
  }
}

export const live2dLayerVerifyDefinition: AgentDefinition = {
  id: LIVE2D_LAYERS_VERIFY_ID,
  version: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
  executionMode: 'model',
  systemPolicy: VERIFY_SYSTEM_POLICY,
  allowedTools: [...ANALYZE_TOOLS],
  outputSchema: live2dLayerVerificationOutputSchema,
  proposalSchema: LIVE2D_LAYERS_VERIFICATION_PROPOSAL_SCHEMA,
  ambiguityPolicy: 'fail_with_questions',
  projection: layerAgentProjection(LIVE2D_LAYERS_VERIFY_ID, LIVE2D_LAYERS_AGENT_DEFINITION_VERSION),
  limits: {
    maxSteps: 3,
    maxWallTimeMs: 180_000,
    maxToolCalls: 4,
    contextBudgetTokens: 64_000
  }
}

export const live2dLayerAgentDefinitions: readonly AgentDefinition[] = [
  live2dLayerOptimizeDefinition,
  live2dLayerAnalyzeDefinition,
  live2dLayerScriptDefinition,
  live2dLayerVerifyDefinition
]
