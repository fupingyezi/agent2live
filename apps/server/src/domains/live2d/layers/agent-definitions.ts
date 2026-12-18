/**
 * 图层功能区的全部定义：PSD 导入与远程分解两个单步工作流，加上优化 pipeline
 * 及其分析、脚本、验证三个子定义。定义与它依赖的提示词、投影同文件，域级清单只做汇总。
 */
import { z } from 'zod'
import {
  LIVE2D_LAYER_AGENT_PROPOSAL_SCHEMA,
  LIVE2D_LAYER_DECOMPOSITION_SCHEMA,
  LIVE2D_LAYER_DOCUMENT_SCHEMA,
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
  AgentRuntimeError,
  SKILL_READ_INSTRUCTIONS_TOOL_ID,
  SKILL_READ_REFERENCE_TOOL_ID,
  type AgentDefinition,
  type ChildAgentDefinition,
  type ContextProjection,
  type ContextSection,
  type PipelineAgentDefinition,
  type PipelineChildResult,
  type PipelineContext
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

export const LIVE2D_LAYERS_ANALYZE_ID = 'live2d.layers.analyze'

export const LIVE2D_LAYERS_SCRIPT_ID = 'live2d.layers.script'

export const LIVE2D_LAYERS_VERIFY_ID = 'live2d.layers.verify'

export const LIVE2D_LAYERS_IMPORT_PSD_ID = 'live2d.layers.import_psd'

export const LIVE2D_LAYERS_DECOMPOSE_ID = 'live2d.layers.decompose'

/** 图层功能区七个定义共用同一个版本号，升级时整区一起走。 */
export const LIVE2D_LAYERS_AGENT_DEFINITION_VERSION = '6.0.0'

export const LIVE2D_LAYER_AGENT_SKILL_ID = 'psd-layer-canvas-assistant'

export const LIVE2D_LAYER_AGENT_SKILL_VERSION = '1.4.0'

export const LIVE2D_LAYERS_ANALYSIS_PROPOSAL_SCHEMA = 'live2d-layer-analysis/2'

export const LIVE2D_LAYERS_SCRIPT_PROPOSAL_SCHEMA = 'live2d-layer-script/3'

export const LIVE2D_LAYERS_VERIFICATION_PROPOSAL_SCHEMA = 'live2d-layer-verification/1'

export const LIVE2D_LAYERS_IMPORT_PSD_PROPOSAL_SCHEMA = LIVE2D_LAYER_DOCUMENT_SCHEMA

export const LIVE2D_LAYERS_DECOMPOSE_PROPOSAL_SCHEMA = LIVE2D_LAYER_DECOMPOSITION_SCHEMA

/** 脚本子定义可用的工具集与打包 Skill 清单声明的工具逐项一致。 */
export const LAYER_SCRIPT_TOOL_IDS = [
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
  LAYER_SPLIT_BY_PATH_TOOL_ID
] as const

const analysisFindingSchema = z
  .object({
    layerId: z.string().min(1).max(64).optional(),
    category: z.enum(['layer', 'visual', 'selection', 'other']),
    detail: z.string().min(1).max(1000),
    confidence: z.number().min(0).max(1).optional()
  })
  .strict()

const layerOcclusionSchema = z
  .object({
    targetLayerId: z.string().min(1).max(64),
    referenceLayerId: z.string().min(1).max(64),
    relation: z.enum(['target_front_of_reference', 'target_behind_reference', 'crossing']),
    frontRegion: z.enum(['overlap', 'outside']),
    missingPixels: z.enum(['none', 'generated', 'absent']),
    confidence: z.number().min(0).max(1),
    evidence: z.string().min(1).max(500)
  })
  .strict()

export const live2dLayerAnalysisOutputSchema = z
  .object({
    schemaVersion: z.literal(LIVE2D_LAYERS_ANALYSIS_PROPOSAL_SCHEMA),
    findings: z.array(analysisFindingSchema).max(32),
    occlusions: z.array(layerOcclusionSchema).max(8),
    summary: z.string().min(1).max(2000)
  })
  .strict()

export type Live2DLayerAnalysisOutput = z.infer<typeof live2dLayerAnalysisOutputSchema>

const boundaryBasisSchema = z
  .object({
    targetLayerId: z.string().min(1).max(64),
    referenceLayerId: z.string().min(1).max(64),
    frontRegion: z.enum(['overlap', 'outside']),
    basis: z.string().min(1).max(500)
  })
  .strict()

export const live2dLayerScriptOutputSchema = z
  .object({
    schemaVersion: z.literal(LIVE2D_LAYERS_SCRIPT_PROPOSAL_SCHEMA),
    operations: layerOperationsSchema,
    previewAssetIds: z.array(z.string().min(1).max(64)).max(8),
    /** 按遮挡拆分时记录参照层与轮廓依据；逃生舱路径可以缺省。 */
    boundaryBasis: z.array(boundaryBasisSchema).max(8).optional(),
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
    /**
     * 视觉结论必须带可核对的读数：只写「看起来没问题」的验证等于没做，
     * 这两项迫使验证者先看预览再判断。
     */
    visualDelta: z
      .object({
        changedAreaRatio: z.number().min(0).max(1),
        edgesContinuous: z.boolean(),
        observed: z.string().min(1).max(1000)
      })
      .strict(),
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
      // 子 run 专属的 task/label 放最后，兄弟 run 的稳定段保持相同前缀。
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

/** 每步上下文只含任务摘要、图层索引、待验证操作与目标层缩略图，不包含完整 PSD 或文档 JSON。 */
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

const ANALYZE_SYSTEM_POLICY = [
  'You are a read-only Live2D layer analyst.',
  'Use document.read, selection.inspect, layer.locate, layer.reference, layer.crop and layer.preview to gather facts about the frozen layer document, the user selection, the original artwork and the target layers.',
  'The selection mask is layer-local pixels of selectionLayerId; pass selectionLayerId to selection.inspect and layer.locate so they map the mask onto the canvas.',
  'If selectionLayerId is null, the selection mask already uses document coordinates; pass null to selection.inspect and layer.locate.',
  'If selectionMaskAssetId is unavailable, skip selection.inspect and mask-based layer.locate calls; analyse the entire target layers instead.',
  'Report verifiable findings covering structure, visual discrepancy and selection coverage. Never invent layer ids or asset ids.',
  'For each target layer that must be split against another layer, answer: who is in front (relation), which side of the reference contour is the front piece (frontRegion: overlap = target pixels inside the reference layer opaque contour, outside = target pixels outside it), whether occluded pixels are missing (missingPixels: none | generated | absent), and the contour evidence.',
  'The boundary is derived from the reference layer opaque alpha contour; never output pixel coordinates.',
  'When a cut path is provided for a target layer (cutPath in the task context), the user owns that layer boundary: do not infer its occlusion boundary or frontRegion; report structure, order and facts for other layers only.',
  'If the original artwork is unavailable, reason from the layer previews and state lower confidence.',
  'Do not write pixels or modify the document.',
  'Return ONLY a JSON object: {"schemaVersion":"live2d-layer-analysis/2","findings":[{"layerId":"...","category":"layer|visual|selection|other","detail":"...","confidence":0.0}],"occlusions":[{"targetLayerId":"...","referenceLayerId":"...","relation":"target_front_of_reference|target_behind_reference|crossing","frontRegion":"overlap|outside","missingPixels":"none|generated|absent","confidence":0.0,"evidence":"..."}],"summary":"..."}.'
].join('\n')

const SCRIPT_SYSTEM_POLICY = [
  'You are the Live2D layer operation author for one layers document.',
  'Follow the bound layer skill: keep the user selection, pinned constraints and locked layers unchanged.',
  'Use document.read, selection.inspect, layer.locate, layer.reference and layer.crop to inspect the frozen layer document, the user selection, the original artwork and the target layers.',
  'When occlusion notes provide a boundary conclusion (relation, frontRegion, missingPixels), split the target layer with layer.split_by_occlusion using the reported referenceLayerId and frontRegion; the operator derives the boundary from the reference layer alpha contour, so never pass guessed pixel coordinates.',
  'The user selection is a guide anchor, not a cut boundary: extensions beyond the selection are allowed when they follow the reference layer contour and are recorded in boundaryBasis (targetLayerId, referenceLayerId, frontRegion, basis).',
  'When a cut path is provided for the target layer, it is the authoritative boundary: call layer.split_by_path with documentId and that layerId once; do not call layer.split_by_color or layer.split_by_occlusion for that layer, and never pass coordinates.',
  'layer.split_by_path returns two same-canvas fragments: a = front piece (user-chosen side), b = back piece. Map a to replace_layer_pixels on the original layer (width/height equal the original layer bbox size, using the a pixelAssetId and previewAssetId) and b to add_layer as a complete layer item (new id, role other, bbox equal to the original layer bbox, copied visible/opacity/blendMode, locked false, preview/pixel assets from b, no selectionMaskAssetId), then reorder_layer so the original front layer sits immediately above the new back layer.',
  'For cut path runs boundaryBasis is not required; if layer.split_by_path returns CUT_PATH_REQUIRED, CUT_PATH_TARGET_MISMATCH, CUT_PATH_INVALID or NO_REGION, stop and return operations=[] with an evidence-based summary.',
  'If occlusion notes are unavailable, report missingPixels=absent or confidence is low, do not call layer.split_by_occlusion; fall back once to layer.intersect_mask with layer.split_by_color, or return operations=[] with an evidence-based summary.',
  'Use layer.intersect_mask only as guidance, or as the cut scope for the layer.split_by_color fallback; do not pass its maskAssetId to layer.split_by_occlusion.',
  'layer.split_by_occlusion returns two same-canvas fragments (a = front piece, b = back piece) with pixelAssetId, previewAssetId, maskAssetId, bbox, contentBbox and pixelCount. When missingPixels=generated, call asset.generate with width and height equal to the target layer bbox, then pass its assetId as generatedAssetId; if approval is rejected or generation fails, stop and return operations=[].',
  'layer.split_by_color returns two same-canvas fragments (a/b) with pixelAssetId, previewAssetId, maskAssetId, bbox, contentBbox and pixelCount. It only uses color or luma as a visual signal; if it returns LAYER_SPLIT_UNSUPPORTED, NO_REGION or MASK_OUTSIDE, stop and return operations=[] with an evidence-based summary.',
  'If layer.split_by_occlusion returns NO_REFERENCE_CONTOUR, BOUNDARY_INVALID or MISSING_PIXELS_UNSUPPORTED, stop or use the single fallback to layer.split_by_color; never guess a boundary.',
  'Map the two fragments into declarative operations: keep the front fragment on the original layer with replace_layer_pixels (width and height equal the original layer bbox size, using that fragment pixelAssetId and previewAssetId); add the back fragment with add_layer as a complete layer item (new layer id, role other, bbox equal to the original layer bbox, copied visible/opacity/blendMode, locked false, preview/pixel assets from the fragment and no selectionMaskAssetId), then use reorder_layer to place the new layer next to the original layer.',
  'All fragment assets keep the original layer bbox canvas size with transparent padding; replace_layer_pixels and add_layer dimensions must always equal the original layer bbox size.',
  'Call layer.preview with the final operations and return its before/after asset ids in previewAssetIds.',
  'Return ONLY a JSON object: {"schemaVersion":"live2d-layer-script/3","operations":[...],"previewAssetIds":["..."],"boundaryBasis":[{"targetLayerId":"...","referenceLayerId":"...","frontRegion":"overlap|outside","basis":"..."}],"summary":"..."}.'
].join('\n')

const VERIFY_SYSTEM_POLICY = [
  'You are a read-only Live2D layer verifier.',
  'Deterministic validation already ran in the host stage; focus on visual and semantic verification of the proposed operations against the frozen snapshot.',
  'The stored document is the base snapshot: add_layer and replace_layer_pixels are not persisted yet. Pass the proposed operations array to document.read, layer.preview, layer.crop and layer.locate to inspect the candidate state; new layer ids and replaced pixels resolve only through those candidate operations.',
  'Start by calling layer.preview with the proposed operations: the flattened before/after composites and isolated previews of changed layers are delivered to you as images on the next step, so look at them before judging.',
  'A complete pixel split recombines into the original image, so the flattened after composite can equal the before image; changedAreaRatio 0 is expected and is not a failure by itself. Judge splits from the changed-layer previews and candidate crops instead.',
  'layer.crop takes a region in layer-local coordinates [x0, y0, x1, y1] of the target layer image, not document coordinates; read the target layer dimensions from document.read first.',
  'Call layer.locate with the target layer ids (including new layer ids created by add_layer), selectionLayerId, the selection mask and the proposed operations to place the change on the original artwork; a high outsideRatio is expected when the boundary follows a reference contour. The change is valid when every changed pixel is inside the authorized target layers and any extension beyond the selection has a reference layer contour basis in boundaryBasis or the occlusion notes.',
  'If selectionLayerId is null, the mask uses document coordinates and may intentionally span target layers.',
  'If the selection mask is unavailable, verify that every operation stays inside targetLayerIds; the selected target layers are the complete allowed scope.',
  'When occlusion notes are present, compare them with the candidate layer previews and crops: record occlusion_relation (the front piece stays in front of the reference and the back piece goes behind it), fragment_coverage (the two fragments together cover the original target pixels without transparent gaps or missing pieces; verify seams from the isolated previews, not from the flattened composite) and reference_contour_fit (the cut follows the reference layer contour, not the selection band or color). Mark these checks not_applicable when the occlusion conclusion is unavailable.',
  'In cut path runs the host deterministically verified the seam, fragment coverage and front/back assignment: mark occlusion_relation, fragment_coverage and reference_contour_fit not_applicable for the cut path target layer, do not fail for contour differences, and verify layer order, naming, preview seam continuity and agreement with the user intent; boundaryBasis is not required.',
  'For occlusion-based splits, check that boundaryBasis entries match the occlusion conclusions; a mismatch must fail.',
  'Visual verification keeps changed area, edge continuity and absence of transparent exposure bands; semantic verification owns occlusion_relation, fragment_coverage and reference_contour_fit.',
  'For color split results, inspect both changed-layer previews and candidate crops and judge whether the split matches the user intent and visible occlusion; a split that cuts shading or ornaments instead of the requested parts must fail.',
  'Report what you actually saw: changedAreaRatio is the approximate share of the flattened preview area that changed, edgesContinuous is whether the modified boundary stays continuous with the surrounding pixels, observed states the concrete visual evidence.',
  'Do not modify the document, write pixels or accept candidates.',
  'Return ONLY a JSON object: {"schemaVersion":"live2d-layer-verification/1","passed":true,"checks":[{"id":"...","status":"pass|fail|not_applicable","message":"..."}],"visualDelta":{"changedAreaRatio":0.0,"edgesContinuous":true,"observed":"..."},"summary":"..."}.'
].join('\n')

const LAYER_ANALYSIS_SLOT = {
  slotId: 'analyze.inspect',
  label: '图层分析',
  focus: '图层层级、透明边缘、选区覆盖、视觉差异与遮挡关系'
} as const

const LAYER_CHILD_MAX_OUTPUT_TOKENS = 32_768

const LAYER_VERIFY_SLOTS = [
  { slotId: 'verify.visual', label: '视觉验证', focus: '预览前后差异、边缘连续性与无透明曝光带' },
  { slotId: 'verify.semantic', label: '语义验证', focus: '遮挡关系、片段覆盖、参照轮廓贴合与图层顺序' }
] as const

function layerFrozenContext(view: LayerAgentSnapshotView): Record<string, unknown> {
  return {
    projectVersionId: view.projectVersionId,
    documentId: view.documentId,
    documentKind: view.documentKind,
    intent: view.intent,
    ...(view.cutPath === null ? {} : { cutPath: view.cutPath }),
    selectionMaskAssetId: view.selectionMaskAssetId,
    selectionLayerId: view.selectionLayerId,
    targetLayerIds: view.targetLayerIds,
    ...(view.baseRowVersion === null ? {} : { baseRowVersion: view.baseRowVersion }),
    ...(view.baseContentHash === null ? {} : { baseContentHash: view.baseContentHash }),
    ...(view.sourceArtAssetId === null ? {} : { sourceArtAssetId: view.sourceArtAssetId }),
    ...(view.pinnedConstraints === null || view.pinnedConstraints === undefined
      ? {}
      : { pinnedConstraints: view.pinnedConstraints })
  }
}

function layerChildPayload<T>(result: PipelineChildResult, schema: z.ZodType<T>): T | null {
  if (result.status !== 'completed' || result.result === null) return null
  const parsed = schema.safeParse(result.result.payload)
  return parsed.success ? parsed.data : null
}

function layerChildFailure(result: PipelineChildResult): string {
  return `${result.slotId}: ${result.status}${result.errorCode === null ? '' : ` (${result.errorCode})`}`
}

function layerAnalysisNotes(result: PipelineChildResult): string {
  const parsed = layerChildPayload(result, live2dLayerAnalysisOutputSchema)
  if (parsed === null) return `图层分析: ${layerChildFailure(result)}`
  return `图层分析: ${parsed.summary}; findings=${JSON.stringify(parsed.findings).slice(0, 1500)}; occlusions=${JSON.stringify(parsed.occlusions).slice(0, 2000)}`
}

type LayerProposalValidationResult = { ok: true } | { ok: false; reason: string }

type LayerProposalValidate = (input: {
  operations: unknown
  previewAssetIds: unknown
}) => Promise<LayerProposalValidationResult>

function layerValidateOf(ctx: PipelineContext): LayerProposalValidate | null {
  const host = ctx.host
  if (host === undefined || typeof host['layerValidate'] !== 'function') return null
  return host['layerValidate'] as LayerProposalValidate
}

function layerBlockedSummary(input: {
  scriptResult: PipelineChildResult
  scriptOutput: Live2DLayerScriptOutput | null
  validation: LayerProposalValidationResult | null
  verifyResults: readonly PipelineChildResult[]
  verifications: ReadonlyArray<Live2DLayerVerificationOutput | null>
}): string {
  const { scriptResult, scriptOutput, validation, verifyResults, verifications } = input
  if (scriptResult.status !== 'completed') return `图层脚本未完成：${layerChildFailure(scriptResult)}`
  if (scriptOutput === null) return '图层脚本输出无效，未生成可应用改动'
  if (scriptOutput.operations.length === 0) return `图层脚本未生成可应用改动：${scriptOutput.summary}`
  if (validation !== null && !validation.ok) return `确定性校验未通过：${validation.reason}`.slice(0, 2000)
  const failedIndex = verifyResults.findIndex((result, index) => {
    const verification = verifications[index] ?? null
    return result.status !== 'completed' || verification === null || !verification.passed
  })
  if (failedIndex >= 0) {
    const result = verifyResults[failedIndex]
    const verification = verifications[failedIndex] ?? null
    if (result !== undefined && result.status !== 'completed')
      return `验证未完成：${layerChildFailure(result)}`
    if (verification !== null) return `验证未通过：${verification.summary}`
    return '验证输出无效，未生成可应用改动'
  }
  return '验证未通过，未生成可应用改动'
}

function layerProposalOf(input: {
  view: LayerAgentSnapshotView
  scriptResult: PipelineChildResult
  scriptOutput: Live2DLayerScriptOutput | null
  validation: LayerProposalValidationResult | null
  verifyResults: readonly PipelineChildResult[]
  verifications: ReadonlyArray<Live2DLayerVerificationOutput | null>
}): unknown {
  const { view, scriptResult, scriptOutput, validation, verifyResults, verifications } = input
  const scriptAccepted = scriptOutput !== null && scriptOutput.operations.length > 0
  const accepted =
    scriptResult.status === 'completed' &&
    scriptAccepted &&
    validation !== null &&
    validation.ok &&
    verifyResults.length === LAYER_VERIFY_SLOTS.length &&
    verifications.length === LAYER_VERIFY_SLOTS.length &&
    verifications.every((verification) => verification !== null && verification.passed)
  if (accepted && scriptOutput !== null) {
    return {
      intent: view.intent ?? '',
      operations: scriptOutput.operations,
      evidence: {
        summary: `已完成图层优化并通过验证：${scriptOutput.summary}`.slice(0, 2000),
        previewAssetIds: scriptOutput.previewAssetIds
      }
    }
  }
  return {
    intent: view.intent ?? '',
    operations: [],
    evidence: {
      summary: layerBlockedSummary({
        scriptResult,
        scriptOutput,
        validation,
        verifyResults,
        verifications
      }).slice(0, 2000),
      previewAssetIds: []
    }
  }
}

/** 固定阶段顺序由运行时执行：分析、脚本串行、宿主确定性校验通过后才进入双验证。 */
async function runLayerOptimizePipeline(ctx: PipelineContext): Promise<unknown> {
  const view = viewOf(ctx.snapshot)
  const frozen = layerFrozenContext(view)
  const cutPathNote =
    view.cutPath === null ? '' : `\n用户已提供权威切分线：targetLayerId=${view.cutPath.targetLayerId}。`
  const analysisResult = await ctx.stage('analyze', () =>
    ctx.runAgent(LAYER_ANALYSIS_SLOT.slotId, {
      definitionId: LIVE2D_LAYERS_ANALYZE_ID,
      definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
      task: `${LAYER_ANALYSIS_SLOT.label}：${LAYER_ANALYSIS_SLOT.focus}。用户意图：${view.intent ?? ''}。目标图层：${view.targetLayerIds.join(', ') || '无'}。${cutPathNote}`,
      context: frozen,
      label: LAYER_ANALYSIS_SLOT.label
    })
  )
  const analysisNotes = layerAnalysisNotes(analysisResult)
  const scriptResult = await ctx.stage('script', () =>
    ctx.runAgent('script.author', {
      definitionId: LIVE2D_LAYERS_SCRIPT_ID,
      definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
      task: `生成图层操作候选。用户意图：${view.intent ?? ''}。${cutPathNote}\n分析结果：\n${analysisNotes}`,
      context: frozen,
      label: '图层脚本'
    })
  )
  const scriptOutput = layerChildPayload(scriptResult, live2dLayerScriptOutputSchema)
  let validation: LayerProposalValidationResult | null = null
  let verifyResults: PipelineChildResult[] = []
  if (scriptResult.status === 'completed' && scriptOutput !== null && scriptOutput.operations.length > 0) {
    const validate = layerValidateOf(ctx)
    if (validate === null) {
      throw new AgentRuntimeError('AGENT_PIPELINE_HOST_MISSING', { reason: 'layerValidate' })
    }
    validation = await ctx.stage('validate', () =>
      validate({
        operations: scriptOutput.operations,
        previewAssetIds: scriptOutput.previewAssetIds
      })
    )
    if (validation.ok) {
      verifyResults = await ctx.stage('verify', async () =>
        Promise.all(
          LAYER_VERIFY_SLOTS.map((slot) =>
            ctx.runAgent(slot.slotId, {
              definitionId: LIVE2D_LAYERS_VERIFY_ID,
              definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
              task: `${slot.label}：${slot.focus}。待验证操作数：${scriptOutput.operations.length}。${cutPathNote}\n分析结果：\n${analysisNotes}`,
              context: { ...frozen, operations: scriptOutput.operations },
              label: slot.label
            })
          )
        )
      )
    }
  }
  const verifications = verifyResults.map((result) =>
    layerChildPayload(result, live2dLayerVerificationOutputSchema)
  )
  return layerProposalOf({
    view,
    scriptResult,
    scriptOutput,
    validation,
    verifyResults,
    verifications
  })
}

/** pipeline 只持有控制流；模型、工具与 Skill 能力全部留在分析、脚本与验证子定义中。 */
export const live2dLayerOptimizeDefinition: PipelineAgentDefinition = {
  id: LIVE2D_LAYERS_OPTIMIZE_ID,
  version: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
  kind: 'pipeline',
  outputSchema: live2dLayerAgentProposalSchema,
  proposalSchema: LIVE2D_LAYER_AGENT_PROPOSAL_SCHEMA,
  limits: {
    tokenBudget: 500_000
  },
  allowedChildren: [
    { definitionId: LIVE2D_LAYERS_ANALYZE_ID, definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION },
    { definitionId: LIVE2D_LAYERS_SCRIPT_ID, definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION },
    { definitionId: LIVE2D_LAYERS_VERIFY_ID, definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION }
  ],
  pipeline: runLayerOptimizePipeline
}

const ANALYZE_TOOLS = [
  LAYER_DOCUMENT_READ_TOOL_ID,
  LAYER_SELECTION_INSPECT_TOOL_ID,
  LAYER_LOCATE_TOOL_ID,
  LAYER_PREVIEW_TOOL_ID,
  LAYER_CROP_TOOL_ID,
  LAYER_REFERENCE_TOOL_ID
] as const

/** 分析、脚本与验证子定义由 pipeline 创建，自身不再创建子 run。 */
export const live2dLayerAnalyzeDefinition: ChildAgentDefinition = {
  id: LIVE2D_LAYERS_ANALYZE_ID,
  version: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
  kind: 'child',
  systemPolicy: ANALYZE_SYSTEM_POLICY,
  allowedTools: [...ANALYZE_TOOLS],
  outputSchema: live2dLayerAnalysisOutputSchema,
  proposalSchema: LIVE2D_LAYERS_ANALYSIS_PROPOSAL_SCHEMA,
  ambiguityPolicy: 'fail_with_questions',
  projection: layerAgentProjection(LIVE2D_LAYERS_ANALYZE_ID, LIVE2D_LAYERS_AGENT_DEFINITION_VERSION),
  limits: {
    maxOutputTokens: LAYER_CHILD_MAX_OUTPUT_TOKENS
  }
}

export const live2dLayerScriptDefinition: ChildAgentDefinition = {
  id: LIVE2D_LAYERS_SCRIPT_ID,
  version: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
  kind: 'child',
  systemPolicy: SCRIPT_SYSTEM_POLICY,
  allowedTools: [...LAYER_SCRIPT_TOOL_IDS],
  outputSchema: live2dLayerScriptOutputSchema,
  proposalSchema: LIVE2D_LAYERS_SCRIPT_PROPOSAL_SCHEMA,
  ambiguityPolicy: 'fail_with_questions',
  skills: [{ id: LIVE2D_LAYER_AGENT_SKILL_ID, version: LIVE2D_LAYER_AGENT_SKILL_VERSION }],
  skillsRequired: true,
  projection: layerAgentProjection(LIVE2D_LAYERS_SCRIPT_ID, LIVE2D_LAYERS_AGENT_DEFINITION_VERSION),
  limits: {
    maxOutputTokens: LAYER_CHILD_MAX_OUTPUT_TOKENS
  }
}

export const live2dLayerVerifyDefinition: ChildAgentDefinition = {
  id: LIVE2D_LAYERS_VERIFY_ID,
  version: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
  kind: 'child',
  systemPolicy: VERIFY_SYSTEM_POLICY,
  allowedTools: [...ANALYZE_TOOLS],
  outputSchema: live2dLayerVerificationOutputSchema,
  proposalSchema: LIVE2D_LAYERS_VERIFICATION_PROPOSAL_SCHEMA,
  ambiguityPolicy: 'fail_with_questions',
  projection: layerAgentProjection(LIVE2D_LAYERS_VERIFY_ID, LIVE2D_LAYERS_AGENT_DEFINITION_VERSION),
  limits: {
    maxOutputTokens: LAYER_CHILD_MAX_OUTPUT_TOKENS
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

const IMPORT_PSD_SYSTEM_POLICY =
  'Import the frozen PSD asset into a normalized layer document candidate without editing any stored document.'

const DECOMPOSE_SYSTEM_POLICY =
  'Decompose the frozen layer-ready artwork into a PSD candidate through the chosen external provider without editing any stored document.'

/** PSD 导入是单步读取工具：输出即候选，接受仍由用户经编辑运行完成。 */
export const live2dLayerImportPsdDefinition: AgentDefinition = {
  id: LIVE2D_LAYERS_IMPORT_PSD_ID,
  version: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
  kind: 'workflow',
  systemPolicy: IMPORT_PSD_SYSTEM_POLICY,
  allowedTools: [LAYERS_IMPORT_PSD_TOOL_ID],
  outputSchema: live2dLayerDocumentStateSchema,
  proposalSchema: LIVE2D_LAYERS_IMPORT_PSD_PROPOSAL_SCHEMA,
  ambiguityPolicy: 'fail_with_questions',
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
  systemPolicy: DECOMPOSE_SYSTEM_POLICY,
  allowedTools: [LAYERS_DECOMPOSE_TOOL_ID],
  outputSchema: live2dLayerDecompositionSchema,
  proposalSchema: LIVE2D_LAYERS_DECOMPOSE_PROPOSAL_SCHEMA,
  ambiguityPolicy: 'fail_with_questions',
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
  live2dLayerOptimizeDefinition,
  live2dLayerAnalyzeDefinition,
  live2dLayerScriptDefinition,
  live2dLayerVerifyDefinition
]
