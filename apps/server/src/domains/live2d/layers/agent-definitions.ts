/**
 * 图层功能区的全部定义：PSD 导入与远程分解两个单步工作流，以及单 Agent 工具循环的图层优化定义。
 * 定义与它依赖的提示词、投影同文件，域级清单只做汇总。
 */
import {
  LIVE2D_LAYER_AGENT_PROPOSAL_SCHEMA,
  LIVE2D_LAYER_DECOMPOSITION_SCHEMA,
  LIVE2D_LAYER_DOCUMENT_SCHEMA,
  LAYER_VALIDATE_TOOL_ID,
  layerOperationsSchema,
  live2dDecomposeParametersSchema,
  live2dDecomposeProviderConfigSchema,
  live2dDecomposeRunProviderModeSchema,
  live2dLayerAgentProposalSchema,
  live2dLayerCutPathSchema,
  live2dLayerDecompositionSchema,
  live2dLayerDocumentStateSchema,
  type LayerOperation,
  type Live2DDecomposeParameters,
  type Live2DDecomposeProviderConfig,
  type Live2DLayerCutPath
} from '@agent2live/contracts'
import {
  SKILL_READ_INSTRUCTIONS_TOOL_ID,
  SKILL_READ_REFERENCE_TOOL_ID,
  type AgentDefinition,
  type ContextProjection,
  type ContextSection,
  type SingleAgentDefinition
} from '@agent2live/agent-runtime'
import {
  LAYERS_DECOMPOSE_TOOL_ID,
  LAYERS_IMPORT_PSD_TOOL_ID,
  type LayersDecomposeInput,
  type LayersImportPsdInput
} from './import-tools'
import {
  LAYER_ASSET_GENERATE_TOOL_ID,
  LAYER_CROP_TOOL_ID,
  LAYER_DOCUMENT_READ_TOOL_ID,
  LAYER_INTERSECT_MASK_TOOL_ID,
  LAYER_LOCATE_TOOL_ID,
  LAYER_PREVIEW_TOOL_ID,
  LAYER_REFERENCE_TOOL_ID,
  LAYER_SELECTION_INSPECT_TOOL_ID,
  LAYER_SPLIT_BY_COLOR_TOOL_ID,
  LAYER_SPLIT_BY_OCCLUSION_TOOL_ID,
  LAYER_SPLIT_BY_PATH_TOOL_ID
} from './agent-tools'

export const LIVE2D_LAYERS_OPTIMIZE_ID = 'live2d.layers.optimize'

export const LIVE2D_LAYERS_IMPORT_PSD_ID = 'live2d.layers.import_psd'

export const LIVE2D_LAYERS_DECOMPOSE_ID = 'live2d.layers.decompose'

/** 图层功能区定义共用同一个版本号，升级时整区一起走。 */
export const LIVE2D_LAYERS_AGENT_DEFINITION_VERSION = '7.0.0'

export const LIVE2D_LAYER_AGENT_SKILL_ID = 'psd-layer-canvas-assistant'

export const LIVE2D_LAYER_AGENT_SKILL_VERSION = '1.5.0'

export const LIVE2D_LAYERS_IMPORT_PSD_PROPOSAL_SCHEMA = LIVE2D_LAYER_DOCUMENT_SCHEMA

export const LIVE2D_LAYERS_DECOMPOSE_PROPOSAL_SCHEMA = LIVE2D_LAYER_DECOMPOSITION_SCHEMA

/** 图层优化 Agent 可用的工具集与打包 Skill 清单声明的工具逐项一致。 */
export const LAYER_OPTIMIZE_TOOL_IDS = [
  SKILL_READ_INSTRUCTIONS_TOOL_ID,
  SKILL_READ_REFERENCE_TOOL_ID,
  LAYER_DOCUMENT_READ_TOOL_ID,
  LAYER_SELECTION_INSPECT_TOOL_ID,
  LAYER_LOCATE_TOOL_ID,
  LAYER_PREVIEW_TOOL_ID,
  LAYER_CROP_TOOL_ID,
  LAYER_REFERENCE_TOOL_ID,
  LAYER_ASSET_GENERATE_TOOL_ID,
  LAYER_INTERSECT_MASK_TOOL_ID,
  LAYER_SPLIT_BY_COLOR_TOOL_ID,
  LAYER_SPLIT_BY_OCCLUSION_TOOL_ID,
  LAYER_SPLIT_BY_PATH_TOOL_ID,
  LAYER_VALIDATE_TOOL_ID
] as const

const NOT_AVAILABLE = '(none)'

const MAX_SAMPLE_LAYERS = 6

interface LayerAgentSnapshotView {
  projectVersionId: string | null
  documentId: string | null
  documentKind: string | null
  intent: string | null
  cutPath: Live2DLayerCutPath | null
  selectionMaskAssetId: string | null
  selectionLayerId: string | null
  /** 分层用原画：与原图层同画布，是选区对齐唯一可用的像素锚点。 */
  sourceArtAssetId: string | null
  targetLayerIds: string[]
  baseRowVersion: number | null
  baseContentHash: string | null
  pendingOperations: LayerOperation[] | null
  pinnedConstraints: unknown
  task: string | null
  label: string | null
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

function cutPathOf(record: Record<string, unknown> | null): Live2DLayerCutPath | null {
  if (record === null) return null
  const parsed = live2dLayerCutPathSchema.safeParse(record.cutPath)
  return parsed.success ? parsed.data : null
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
    cutPath: cutPathOf(record),
    selectionMaskAssetId: record === null ? null : stringOf(record.selectionMaskAssetId),
    selectionLayerId: record === null ? null : stringOf(record.selectionLayerId),
    sourceArtAssetId: record === null ? null : stringOf(record.sourceArtAssetId),
    targetLayerIds: record === null ? [] : stringsOf(record.targetLayerIds),
    baseRowVersion: record === null ? null : integerOf(record.baseRowVersion),
    baseContentHash: record === null ? null : stringOf(record.baseContentHash),
    pendingOperations: pending !== null && pending.success ? pending.data : null,
    pinnedConstraints: record === null ? null : (record.pinnedConstraints ?? null),
    task: record === null ? null : stringOf(record.task),
    label: record === null ? null : stringOf(record.label),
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
      `selectionMaskAssetId=${view.selectionMaskAssetId ?? NOT_AVAILABLE}`,
      // mask 是选区图层的本地像素，坐标映射和越界判断都要带上这个图层。
      `selectionLayerId=${view.selectionLayerId ?? NOT_AVAILABLE}`,
      `selectionScope=${
        view.selectionMaskAssetId === null
          ? 'entire_target_layers'
          : view.selectionLayerId === null
            ? 'document_selection_mask'
            : 'layer_selection_mask'
      }`,
      // 路径模式只暴露存在性与目标层；切分线点列留在冻结快照，不进入模型上下文。
      `cutPath=${view.cutPath === null ? NOT_AVAILABLE : `user-provided targetLayerId=${view.cutPath.targetLayerId}`}`,
      // 原画缺失时明说，调用方不必再猜 layer.locate 为何没有叠加图。
      `sourceArtAssetId=${view.sourceArtAssetId ?? NOT_AVAILABLE}`,
      // task/label 放最后，不影响冻结上下文稳定段的前缀。
      ...(view.task === null ? [] : [`task=${view.task}`]),
      ...(view.label === null ? [] : [`label=${view.label}`])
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
        `blend=${item.blendMode}`,
        `pixelAssetId=${item.pixelAssetId ?? NOT_AVAILABLE}`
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

function pinnedSection(view: LayerAgentSnapshotView): ContextSection | null {
  if (!Array.isArray(view.pinnedConstraints) || view.pinnedConstraints.length === 0) return null
  return {
    id: 'pinned',
    kind: 'summary',
    text: JSON.stringify({ pinnedConstraints: view.pinnedConstraints })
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

/** 每步上下文只含任务摘要、图层索引、候选操作与目标层缩略图，不包含完整 PSD 或文档 JSON。 */
function layerAgentProjection(id: string, version: string): ContextProjection {
  return {
    id,
    version,
    project({ snapshot }): ContextSection[] {
      const view = viewOf(snapshot)
      const proposal = proposalSection(view)
      const pinned = pinnedSection(view)
      return [
        layerIndexSection(view),
        ...(pinned === null ? [] : [pinned]),
        ...(proposal === null ? [] : [proposal]),
        sampleSection(view),
        taskSection(view)
      ]
    }
  }
}

const LAYER_OPTIMIZE_SYSTEM_PROMPT = [
  'You are the Live2D layer editor agent for one frozen layers document.',
  'Follow the bound layer skill: keep the user selection as a guide anchor, respect pinned constraints and never modify locked layers.',
  'Start by reading the layer document; use selection.inspect, layer.reference, layer.crop, layer.locate and layer.preview whenever you need to verify facts or inspect images. Never invent layer ids or asset ids.',
  'When a cut path exists for a target layer, it is the authoritative boundary: use layer.split_by_path for that layer only; replace the original layer with fragment a (front) and add fragment b (back) as a role other layer immediately below it. Do not guess coordinates.',
  'Otherwise choose the appropriate host split operator from the observed artwork: layer.split_by_occlusion follows a reference layer alpha contour and takes referenceLayerId and frontRegion; layer.split_by_color is available when color or luma is the intended boundary; layer.intersect_mask only provides selection guidance. Operator errors are feedback: inspect the cause and adjust parameters or choose another valid approach.',
  'Map split fragments to declarative operations: use replace_layer_pixels on the original layer (width and height equal the original layer bbox size, using that fragment pixelAssetId and previewAssetId); use add_layer for the new layer (new id, role other, bbox equal to the original layer bbox, copied visible/opacity/blendMode, locked false, fragment preview/pixel assets, no selectionMaskAssetId); use reorder_layer so the front layer sits immediately above the back layer when splitting in front/back order.',
  'All fragment assets use the original layer bbox canvas size with transparent padding. asset.generate requires user approval; if approval is rejected or generation fails, treat it as a tool result and choose a safe alternative or explain why no change is possible.',
  'Before finishing, call layer.preview with the final operations to obtain previewAssetIds, then call layer.validate with the operations and previewAssetIds. Review the returned images and issues: fix every block issue; handle warnings if they matter, or explain deliberate warnings in the summary. Do not output operations that layer.validate reports as blocked.',
  'Do not write the layer document directly, accept candidates or return markdown. Return ONLY one JSON object matching the proposal contract: {"intent":"...","operations":[...],"evidence":{"summary":"...","previewAssetIds":["..."]}}.',
  'Return operations=[] with an evidence-based summary only when no safe applicable change can be produced.'
].join('\n')

const LAYER_OPTIMIZE_MAX_OUTPUT_TOKENS = 32_768

export const live2dLayerOptimizeDefinition: SingleAgentDefinition = {
  id: LIVE2D_LAYERS_OPTIMIZE_ID,
  version: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
  kind: 'single',
  systemPrompt: LAYER_OPTIMIZE_SYSTEM_PROMPT,
  allowedTools: [...LAYER_OPTIMIZE_TOOL_IDS],
  outputSchema: live2dLayerAgentProposalSchema,
  proposalSchema: LIVE2D_LAYER_AGENT_PROPOSAL_SCHEMA,
  ambiguityHandling: 'fail_with_questions',
  skills: [{ id: LIVE2D_LAYER_AGENT_SKILL_ID, version: LIVE2D_LAYER_AGENT_SKILL_VERSION }],
  skillsRequired: true,
  projection: layerAgentProjection(LIVE2D_LAYERS_OPTIMIZE_ID, LIVE2D_LAYERS_AGENT_DEFINITION_VERSION),
  limits: {
    tokenBudget: 500_000,
    maxOutputTokens: LAYER_OPTIMIZE_MAX_OUTPUT_TOKENS
  }
}

export interface Live2DLayersSnapshot {
  schemaVersion: string
  projectVersionId: string
  documentId: string
  documentKind: string
  /** 运行创建时冻结的 PSD 资产；只有图层导入运行携带。 */
  psdAssetId: string | null
  /** 运行创建时冻结的准备文档与已接受的分层用立绘；只有分解运行携带。 */
  preparationDocumentId: string | null
  layerReadyArtAssetId: string | null
  providerMode: string | null
  /** 本次运行覆盖的服务地址与钥匙串引用；缺省字段回落到宿主配置。 */
  providerConfig: Live2DDecomposeProviderConfig | null
  /** 运行创建时冻结的分解参数；缺省参数由提供方适配器补齐。 */
  parameters: Live2DDecomposeParameters | null
  consentHash: string | null
}

/** 工作流输入只取运行创建时冻结的文档与 PSD 资产，定义本身不携带动态资产 id。 */
export function layersImportPsdInput(snapshot: unknown): LayersImportPsdInput {
  const record = recordOf(snapshot)
  const documentId = record === null ? null : stringOf(record.documentId)
  const psdAssetId = record === null ? null : stringOf(record.psdAssetId)
  if (documentId === null) {
    throw new Error('live2d layers snapshot is missing documentId')
  }
  if (psdAssetId === null) {
    throw new Error('live2d layers snapshot is missing psdAssetId')
  }
  return { documentId, psdAssetId }
}

/**
 * 分解步骤的输入全部来自运行创建时的冻结上下文：准备文档、已接受立绘、提供方模式
 * 与上传授权都不从当前文档状态重新推导，避免运行中途被另一张图替换。
 */
export function layersDecomposeInput(snapshot: unknown): LayersDecomposeInput {
  const record = recordOf(snapshot)
  const documentId = record === null ? null : stringOf(record.documentId)
  const preparationDocumentId = record === null ? null : stringOf(record.preparationDocumentId)
  const layerReadyArtAssetId = record === null ? null : stringOf(record.layerReadyArtAssetId)
  const providerMode = live2dDecomposeRunProviderModeSchema.safeParse(record?.providerMode)
  const rawProviderConfig = record === null ? undefined : record.providerConfig
  const providerConfig =
    rawProviderConfig === undefined || rawProviderConfig === null
      ? null
      : live2dDecomposeProviderConfigSchema.safeParse(rawProviderConfig)
  const rawParameters = record === null ? undefined : record.parameters
  const parameters =
    rawParameters === undefined || rawParameters === null
      ? null
      : live2dDecomposeParametersSchema.safeParse(rawParameters)
  const consentHash = record === null ? null : stringOf(record.consentHash)
  if (documentId === null) {
    throw new Error('live2d layers snapshot is missing documentId')
  }
  if (preparationDocumentId === null) {
    throw new Error('live2d layers snapshot is missing preparationDocumentId')
  }
  if (layerReadyArtAssetId === null) {
    throw new Error('live2d layers snapshot is missing layerReadyArtAssetId')
  }
  if (!providerMode.success) {
    throw new Error('live2d layers snapshot is missing a remote providerMode')
  }
  if (providerConfig !== null && !providerConfig.success) {
    throw new Error('live2d layers snapshot has invalid providerConfig')
  }
  if (parameters !== null && !parameters.success) {
    throw new Error('live2d layers snapshot has invalid decompose parameters')
  }
  return {
    documentId,
    preparationDocumentId,
    layerReadyArtAssetId,
    providerMode: providerMode.data,
    ...(providerConfig === null ? {} : { providerConfig: providerConfig.data }),
    ...(parameters === null ? {} : { parameters: parameters.data }),
    ...(consentHash === null ? {} : { consentHash })
  }
}

const IMPORT_PSD_SYSTEM_PROMPT =
  'Import the frozen PSD asset into a normalized layer document candidate without editing any stored document.'

const DECOMPOSE_SYSTEM_PROMPT =
  'Decompose the frozen layer-ready artwork into a PSD candidate through the chosen external provider without editing any stored document.'

/** PSD 导入是单步读取工具：输出即候选，接受仍由用户经编辑运行完成。 */
export const live2dLayerImportPsdDefinition: AgentDefinition = {
  id: LIVE2D_LAYERS_IMPORT_PSD_ID,
  version: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
  kind: 'workflow',
  systemPrompt: IMPORT_PSD_SYSTEM_PROMPT,
  allowedTools: [LAYERS_IMPORT_PSD_TOOL_ID],
  outputSchema: live2dLayerDocumentStateSchema,
  proposalSchema: LIVE2D_LAYERS_IMPORT_PSD_PROPOSAL_SCHEMA,
  ambiguityHandling: 'fail_with_questions',
  projection: null,
  limits: {},
  toolWorkflow: [
    {
      toolId: LAYERS_IMPORT_PSD_TOOL_ID,
      inputFromSnapshot: (snapshot) => layersImportPsdInput(snapshot)
    }
  ]
}

/** 远程分解由工具超时覆盖排队与下载；发起运行即授权，没有审批等待窗口。 */
export const live2dLayerDecomposeDefinition: AgentDefinition = {
  id: LIVE2D_LAYERS_DECOMPOSE_ID,
  version: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
  kind: 'workflow',
  systemPrompt: DECOMPOSE_SYSTEM_PROMPT,
  allowedTools: [LAYERS_DECOMPOSE_TOOL_ID],
  outputSchema: live2dLayerDecompositionSchema,
  proposalSchema: LIVE2D_LAYERS_DECOMPOSE_PROPOSAL_SCHEMA,
  ambiguityHandling: 'fail_with_questions',
  projection: null,
  limits: {},
  toolWorkflow: [
    {
      toolId: LAYERS_DECOMPOSE_TOOL_ID,
      inputFromSnapshot: (snapshot) => layersDecomposeInput(snapshot)
    }
  ]
}

/** 功能区清单：导入、分解与优化工作流的全部定义，顺序即目录里的展示顺序。 */
export const live2dLayerAgentDefinitions: readonly AgentDefinition[] = [
  live2dLayerImportPsdDefinition,
  live2dLayerDecomposeDefinition,
  live2dLayerOptimizeDefinition
]
