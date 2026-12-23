import { randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import {
  boardReferenceAssetsSchema,
  facialExpressionPlanSchema,
  facialPlanPendingItems,
  hashCanonical,
  LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA,
  live2dLayerDocumentStateSchema,
  live2dLayerStateOutputSchema,
  type BoardReferenceAsset,
  type FacialExpressionPlan,
  type FacialExpressionResultMaterialSource,
  type LayerOperation,
  type Live2DLayerDocumentItem,
  type Live2DLayerDocumentState,
  type Live2DLayerStateResult
} from '@agent2live/contracts'
import type { AgentRunRecord } from '@agent2live/agent-runtime'
import { AppError } from '../../../platform/errors'
import type { AssetService } from '../../../platform/services/assets'
import type { AuditService } from '../../../platform/services/audit'
import type { Live2DDocumentService } from '../documents'
import { LIVE2D_DOCUMENT_AGENT_SCOPE } from '../scope'
import type { Live2DEditRunService } from '../edit-runs'
import {
  applyLayerOperationBatch,
  createLayerOperationAssetLookup,
  type LayerOperationAssetLookup
} from './operation-validator'
import type { FacialPreviewMetrics, LayerPreviewService } from './preview-service'
import { LIVE2D_LAYERS_STATE_ID, isSupportedLive2DLayersDefinitionVersion } from './agent-definitions'
import { analyzeFacialParts, facialPartGroupOf } from './facial-parts'
import {
  deriveFacialStateOperations,
  facialBlockerMessage,
  isBackgroundFacialLayer
} from './facial-state-operations'
import { confirmationForState, facialRunDependency } from './facial-dependencies'
import type { FacialExpressionResultService } from './facial-expression-results'

export interface LayerStateAdapterDeps {
  db: Database.Database
  documents: Pick<Live2DDocumentService, 'get'>
  editRuns: Pick<Live2DEditRunService, 'findByAgentRunIdAndResultId' | 'recordResultCandidate'>
  previews: Pick<LayerPreviewService, 'render' | 'renderFacial'>
  assets: Pick<AssetService, 'getAsset' | 'openContent' | 'ingestGenerated'>
  audit?: Pick<AuditService, 'append'>
  facialResults?: Pick<FacialExpressionResultService, 'recordResult'> | undefined
}

interface LayerStateRunContext {
  projectVersionId: string
  documentId: string
  intent: string
  source: 'auto' | 'agent'
  boardReferenceAssets: BoardReferenceAsset[]
  facialPlan: FacialExpressionPlan | null
  baseContentHash: string
}

export type LayerStateFinalizeResult = 'recorded' | 'skipped'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function newLayerId(): string {
  return `lyr_${randomUUID().replace(/-/g, '')}`
}

function referenceAssetIdsOfResult(
  result: Live2DLayerStateResult,
  context: LayerStateRunContext
): string[] | undefined {
  const raw = result.evidence['referenceAssetIds']
  if (!Array.isArray(raw)) return undefined
  const allowed = new Set(context.boardReferenceAssets.map((reference) => reference.assetId))
  const ids = [
    ...new Set(raw.filter((entry): entry is string => typeof entry === 'string' && allowed.has(entry)))
  ]
  return ids.length === 0 ? undefined : ids.slice(0, 16)
}

function operationsForResult(
  result: Live2DLayerStateResult,
  context: LayerStateRunContext
): LayerOperation[] {
  const operations: LayerOperation[] = []
  const newLayerIds: string[] = []
  const referenceAssetIds = referenceAssetIdsOfResult(result, context)
  for (const newLayer of result.newLayers ?? []) {
    const layerId = newLayerId()
    newLayerIds.push(layerId)
    const layer: Live2DLayerDocumentItem = {
      id: layerId,
      name: newLayer.name,
      role: newLayer.role,
      bbox: newLayer.bbox,
      visible: result.kind === 'add_layer',
      opacity: 1,
      blendMode: 'normal',
      previewAssetId: newLayer.previewAssetId,
      pixelAssetId: newLayer.pixelAssetId,
      locked: false,
      source: {
        kind: result.kind === 'add_layer_state' ? 'layer_state' : 'missing_layer',
        ...(referenceAssetIds === undefined ? {} : { referenceAssetIds })
      }
    }
    operations.push({
      type: 'add_layer',
      layer,
      ...(result.kind === 'add_layer' && newLayer.afterLayerId !== undefined && newLayer.afterLayerId !== null
        ? { afterLayerId: newLayer.afterLayerId }
        : {})
    })
  }
  if (result.kind === 'add_layer_state') {
    operations.push({
      type: 'add_layer_state',
      state: {
        id: result.id,
        label: result.label,
        showLayerIds: newLayerIds,
        hideLayerIds: result.hideLayerIds ?? [],
        source: context.source
      }
    })
  }
  return operations
}

const MATERIAL_SOURCES: readonly FacialExpressionResultMaterialSource[] = [
  'none',
  'reference',
  'generated',
  'reused',
  'base'
]

function facialErrorReason(text: string | null | undefined, fallback: string): string {
  const trimmed = text?.trim() ?? ''
  return (trimmed.length > 0 ? trimmed : fallback).slice(0, 500)
}

function isUnauthorizedFailure(reason: string, evidence: Record<string, unknown>): boolean {
  if (evidence['unauthorized'] === true) return true
  return /未获授权|未授权|not\s+authorized|unauthorized/i.test(reason)
}

function facialMetricFailureReason(metrics: FacialPreviewMetrics): string {
  const parts: string[] = []
  if (metrics.holes > 0) parts.push('隐藏原图层后出现透明穿孔')
  if (metrics.changedOutsideRegion > 0) parts.push('动作区域外的画面发生变化')
  if (metrics.protectedChanged > 0) parts.push('保护图层区域发生变化')
  if (metrics.actionRegionChanged === 0) parts.push('动作区域没有可见变化')
  if (metrics.residualOriginal > 0) parts.push('原有部件仍有残留')
  return parts.length === 0 ? '预览检查未通过' : `预览检查未通过：${parts.join('；')}`
}

function facialMaterialSourceOfResult(
  result: Live2DLayerStateResult,
  lookupAsset: LayerOperationAssetLookup,
  actionKey: string
): FacialExpressionResultMaterialSource {
  let generated = false
  for (const layer of result.newLayers ?? []) {
    for (const assetId of [layer.pixelAssetId, layer.previewAssetId]) {
      const facts = lookupAsset(assetId)
      if (facts === null) continue
      const partPrefix = `live2d-facial-part@${actionKey}@`
      if (facts.modelRefs.some((ref) => ref?.startsWith(partPrefix) === true)) return 'reused'
      if (facts.sourceRefs.some((ref) => ref?.startsWith('live2d-layer-asset:') === true)) {
        generated = true
      }
    }
  }
  return generated ? 'generated' : 'reference'
}

function materialSourceOfEvidence(evidence: Record<string, unknown>): FacialExpressionResultMaterialSource {
  const value = evidence['materialSource']
  return typeof value === 'string' && (MATERIAL_SOURCES as readonly string[]).includes(value)
    ? (value as FacialExpressionResultMaterialSource)
    : 'generated'
}

/**
 * 图层状态运行收尾：一次运行内多个结果各自落成独立候选；失败结果不记录候选也不进入文档，
 * 任一结果的校验、预览或落库失败都不影响其他结果。
 */
export class LayerStateAdapter {
  private readonly lookupAsset: LayerOperationAssetLookup

  constructor(private readonly deps: LayerStateAdapterDeps) {
    this.lookupAsset = createLayerOperationAssetLookup(deps.db)
  }

  async finalizeCompletedRun(run: AgentRunRecord): Promise<LayerStateFinalizeResult> {
    if (run.status !== 'completed') return 'skipped'
    const expected = this.runContext(run)
    if (expected === null) return this.skip(run, 'invalid_run_context')
    const parsedOutput = this.parseOutput(run)
    if (parsedOutput === null) return this.skip(run, 'invalid_output')
    let document
    try {
      document = this.deps.documents.get(expected.documentId)
    } catch {
      return this.skip(run, 'document_missing')
    }
    if (
      document.kind !== 'layers' ||
      document.live2dProjectVersionId !== expected.projectVersionId ||
      document.contentHash !== expected.baseContentHash
    ) {
      return this.skip(run, 'base_changed')
    }
    const baseState = live2dLayerDocumentStateSchema.safeParse(document.state)
    if (!baseState.success) return this.skip(run, 'invalid_base_state')
    if (expected.facialPlan !== null) {
      return this.finalizeFacialRun(run, expected, document, baseState.data, parsedOutput)
    }
    let recorded = false
    for (const result of parsedOutput.results) {
      if (result.status === 'failed') continue
      if (this.deps.editRuns.findByAgentRunIdAndResultId(run.id, result.id) !== null) continue
      if (result.kind === 'add_layer_state' && result.id.length === 0) continue
      const resultContext = this.candidateContext(expected, document.rowVersion, result)
      const proposalHash = hashCanonical(result)
      const operations = operationsForResult(result, expected)
      let candidateState: Live2DLayerDocumentState
      try {
        candidateState = applyLayerOperationBatch({
          storedState: baseState.data,
          operations,
          actor: 'ai',
          run: { id: run.id },
          lookupAsset: this.lookupAsset
        })
      } catch {
        continue
      }
      let preview
      try {
        preview = await this.deps.previews.render({
          documentId: document.id,
          state: baseState.data,
          operations,
          activeLayerStateId: result.kind === 'add_layer_state' ? result.id : null
        })
      } catch {
        continue
      }
      try {
        await this.deps.editRuns.recordResultCandidate({
          agentRunId: run.id,
          resultId: result.id,
          documentId: document.id,
          definitionId: LIVE2D_LAYERS_STATE_ID,
          definitionVersion: run.definitionVersion,
          baseRowVersion: document.rowVersion,
          baseContentHash: expected.baseContentHash,
          intent: expected.intent,
          operationSource: 'ai',
          proposalSchema: LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA,
          proposalHash,
          context: resultContext,
          candidateOperations: operations,
          beforeAssetIds: [preview.beforeAssetId],
          afterAssetIds: [preview.afterAssetId],
          evidence: {
            ...result.evidence,
            kind: result.kind,
            label: result.label,
            newLayerCount: result.newLayers?.length ?? 0,
            ...(result.hideLayerIds === undefined ? {} : { hideLayerIds: result.hideLayerIds }),
            validation: candidateState.validation
          }
        })
        recorded = true
      } catch (error) {
        if (
          error instanceof AppError &&
          (error.code === 'LIVE2D_EDIT_RUN_STALE' || error.code === 'RESOURCE_NOT_FOUND')
        ) {
          continue
        }
        throw error
      }
    }
    return recorded ? 'recorded' : 'skipped'
  }

  /** 脸部计划按动作逐项收尾：宿主补全隐藏集合、计算插入位置并核对三帧预览指标。 */
  private async finalizeFacialRun(
    run: AgentRunRecord,
    expected: LayerStateRunContext,
    document: ReturnType<LayerStateAdapterDeps['documents']['get']>,
    baseState: Live2DLayerDocumentState,
    parsedOutput: { results: Live2DLayerStateResult[] }
  ): Promise<LayerStateFinalizeResult> {
    if (expected.facialPlan === null) return 'skipped'
    const confirmation = confirmationForState(this.deps.db, document.id, baseState)?.confirmation ?? null
    const inventory = await analyzeFacialParts({
      state: baseState,
      openContent: (assetId) => ({ bytes: this.deps.assets.openContent(assetId).bytes }),
      confirmation
    })
    const dependency = facialRunDependency(this.deps.db, document.id, baseState)
    const resultsByAction = new Map<string, Live2DLayerStateResult[]>()
    for (const result of parsedOutput.results) {
      const list = resultsByAction.get(result.id) ?? []
      list.push(result)
      resultsByAction.set(result.id, list)
    }
    const recordResult = (
      actionKey: string,
      input: {
        status: Parameters<FacialExpressionResultService['recordResult']>[0]['status']
        stage: Parameters<FacialExpressionResultService['recordResult']>[0]['stage']
        reason?: string | null
        retryable?: boolean
        candidateId?: string | null
        materialSource?: FacialExpressionResultMaterialSource
        evidence?: Record<string, unknown>
      }
    ): void => {
      this.deps.facialResults?.recordResult({
        agentRunId: run.id,
        actionKey,
        dependencyFingerprint: dependency.dependencyFingerprint,
        ...input
      })
    }
    let recorded = false
    for (const item of facialPlanPendingItems(expected.facialPlan)) {
      const matches = resultsByAction.get(item.actionKey) ?? []
      if (matches.length > 1) {
        recordResult(item.actionKey, {
          status: 'needs_repair',
          stage: 'validation',
          reason: '模型返回了重复的动作结果',
          retryable: true,
          materialSource: 'none'
        })
        continue
      }
      const existingCandidate = this.deps.editRuns.findByAgentRunIdAndResultId(run.id, item.actionKey)
      if (existingCandidate !== null) {
        const materialSource = materialSourceOfEvidence(existingCandidate.evidence)
        recordResult(item.actionKey, {
          status: materialSource === 'reused' ? 'reused' : 'needs_confirmation',
          stage: 'completed',
          reason: null,
          retryable: false,
          candidateId: existingCandidate.id,
          materialSource,
          evidence: { recoveredCandidateId: existingCandidate.id }
        })
        recorded = true
        continue
      }
      const result = matches[0]
      if (result === undefined) {
        recordResult(item.actionKey, {
          status: 'failed',
          stage: 'validation',
          reason: '模型未返回该动作结果',
          retryable: true,
          materialSource: 'none'
        })
        continue
      }
      if (result.status === 'failed') {
        const reason = facialErrorReason(result.failureReason, '模型报告该动作生成失败')
        recordResult(item.actionKey, {
          status: isUnauthorizedFailure(reason, result.evidence) ? 'unauthorized' : 'failed',
          stage: 'generation',
          reason,
          retryable: true,
          materialSource: 'none'
        })
        continue
      }
      const derived = deriveFacialStateOperations({
        state: baseState,
        inventory,
        actionKey: item.actionKey,
        label: item.label,
        result,
        source: expected.source,
        referenceAssetIds: referenceAssetIdsOfResult(result, expected)
      })
      if (!derived.ok) {
        const outOfScope = derived.blockers.some((blocker) => blocker.code === 'HIDE_OUT_OF_SCOPE')
        recordResult(item.actionKey, {
          status: outOfScope ? 'needs_confirmation' : 'needs_repair',
          stage: 'validation',
          reason: facialErrorReason(facialBlockerMessage(derived.blockers), '动作操作未通过校验'),
          retryable: true,
          materialSource: 'none',
          evidence: { blockers: derived.blockers }
        })
        continue
      }
      let candidateState: Live2DLayerDocumentState
      try {
        candidateState = applyLayerOperationBatch({
          storedState: baseState,
          operations: derived.operations,
          actor: 'ai',
          run: { id: run.id },
          lookupAsset: this.lookupAsset
        })
      } catch {
        recordResult(item.actionKey, {
          status: 'needs_repair',
          stage: 'validation',
          reason: '候选图层操作校验失败，请检查素材或图层顺序',
          retryable: true,
          materialSource: 'none'
        })
        continue
      }
      const hideById = new Map(baseState.items.map((entry) => [entry.id, entry]))
      const hideItems = derived.hideLayerIds
        .map((layerId) => hideById.get(layerId))
        .filter((entry): entry is Live2DLayerDocumentItem => entry !== undefined)
      if (hideItems.length === 0) {
        recordResult(item.actionKey, {
          status: 'needs_repair',
          stage: 'validation',
          reason: '未找到可替换的原有图层',
          retryable: true,
          materialSource: 'none'
        })
        continue
      }
      const groupBbox: [number, number, number, number] = [
        Math.min(...hideItems.map((entry) => entry.bbox[0])),
        Math.min(...hideItems.map((entry) => entry.bbox[1])),
        Math.max(...hideItems.map((entry) => entry.bbox[2])),
        Math.max(...hideItems.map((entry) => entry.bbox[3]))
      ]
      const occluderIds = new Set<string>()
      for (const groupId of derived.groupIds) {
        for (const layerId of facialPartGroupOf(inventory, groupId).protectedIds) {
          const entry = hideById.get(layerId)
          if (entry !== undefined && !isBackgroundFacialLayer(entry)) occluderIds.add(layerId)
        }
      }
      const newLayerBboxes = derived.operations
        .filter((operation) => operation.type === 'add_layer')
        .map((operation) => operation.layer.bbox)
      let frames
      try {
        frames = await this.deps.previews.renderFacial({
          documentId: document.id,
          state: baseState,
          operations: derived.operations,
          activeLayerStateId: item.actionKey,
          hideLayerIds: derived.hideLayerIds,
          groupBbox,
          newLayerBboxes,
          occluderLayerIds: [...occluderIds]
        })
      } catch {
        recordResult(item.actionKey, {
          status: 'failed',
          stage: 'preview',
          reason: '预览生成失败，请重试',
          retryable: true,
          materialSource: 'none'
        })
        continue
      }
      const metrics = frames.metrics
      if (
        metrics.holes > 0 ||
        metrics.changedOutsideRegion > 0 ||
        metrics.protectedChanged > 0 ||
        metrics.actionRegionChanged === 0 ||
        metrics.residualOriginal > 0
      ) {
        recordResult(item.actionKey, {
          status: 'needs_repair',
          stage: 'preview',
          reason: facialMetricFailureReason(metrics),
          retryable: true,
          materialSource: 'none',
          evidence: { previewMetrics: metrics }
        })
        continue
      }
      const materialSource = facialMaterialSourceOfResult(result, this.lookupAsset, item.actionKey)
      try {
        const candidate = await this.deps.editRuns.recordResultCandidate({
          agentRunId: run.id,
          resultId: item.actionKey,
          documentId: document.id,
          definitionId: LIVE2D_LAYERS_STATE_ID,
          definitionVersion: run.definitionVersion,
          baseRowVersion: document.rowVersion,
          baseContentHash: expected.baseContentHash,
          intent: expected.intent,
          operationSource: 'ai',
          proposalSchema: LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA,
          proposalHash: hashCanonical(result),
          context: {
            ...this.candidateContext(expected, document.rowVersion, result),
            facial: {
              actionKey: item.actionKey,
              actionLabel: item.label,
              planVersion: expected.facialPlan.planVersion,
              groupFingerprint: derived.groupFingerprint,
              groupVersion: dependency.groupVersion,
              dependencyFingerprint: dependency.dependencyFingerprint,
              hideLayerIds: derived.hideLayerIds
            }
          },
          candidateOperations: derived.operations,
          beforeAssetIds: [frames.defaultAssetId],
          afterAssetIds: [frames.finalAssetId],
          evidence: {
            ...result.evidence,
            kind: result.kind,
            label: item.label,
            newLayerCount: result.newLayers?.length ?? 0,
            hideLayerIds: derived.hideLayerIds,
            derivedOperationsHash: derived.derivedOperationsHash,
            groupFingerprint: derived.groupFingerprint,
            groupVersion: dependency.groupVersion,
            dependencyFingerprint: dependency.dependencyFingerprint,
            materialSource,
            facialFrames: {
              defaultAssetId: frames.defaultAssetId,
              hiddenAssetId: frames.hiddenAssetId,
              finalAssetId: frames.finalAssetId,
              width: frames.width,
              height: frames.height
            },
            previewMetrics: frames.metrics,
            validation: candidateState.validation
          }
        })
        recorded = true
        recordResult(item.actionKey, {
          status: materialSource === 'reused' ? 'reused' : 'needs_confirmation',
          stage: 'completed',
          reason: null,
          retryable: false,
          candidateId: candidate.id,
          materialSource,
          evidence: {
            derivedOperationsHash: derived.derivedOperationsHash,
            hideLayerIds: derived.hideLayerIds,
            groupVersion: dependency.groupVersion,
            previewMetrics: frames.metrics,
            ...(typeof result.evidence['summary'] === 'string' ? { summary: result.evidence['summary'] } : {})
          }
        })
      } catch (error) {
        if (error instanceof AppError) {
          recordResult(item.actionKey, {
            status: 'failed',
            stage: 'write',
            reason:
              error.code === 'LIVE2D_EDIT_RUN_STALE' || error.code === 'RESOURCE_NOT_FOUND'
                ? '基础文档已变更，请重新生成'
                : '写入候选失败，请重试',
            retryable: true,
            materialSource
          })
          continue
        }
        throw error
      }
    }
    return recorded ? 'recorded' : 'skipped'
  }

  private candidateContext(
    expected: LayerStateRunContext,
    baseRowVersion: number,
    result: Live2DLayerStateResult
  ): Record<string, unknown> {
    return {
      projectVersionId: expected.projectVersionId,
      source: expected.source,
      resultId: result.id,
      kind: result.kind,
      label: result.label,
      baseRowVersion,
      baseContentHash: expected.baseContentHash,
      ...(expected.boardReferenceAssets.length === 0
        ? {}
        : { boardReferenceAssetIds: expected.boardReferenceAssets.map((reference) => reference.assetId) })
    }
  }

  private skip(run: AgentRunRecord, reason: string): LayerStateFinalizeResult {
    try {
      this.deps.audit?.append({
        actor: { kind: 'system', component: 'live2d-layer-state-agent' },
        action: 'live2d_layer_state_agent.finalize_skipped',
        targetType: 'agent_run',
        targetId: run.id,
        outcome: 'failed',
        requestId: run.id,
        traceId: run.id,
        metadata: { reason: reason.slice(0, 200) }
      })
    } catch {
      // 审计写入失败不改变收尾结论。
    }
    return 'skipped'
  }

  private runContext(run: AgentRunRecord): LayerStateRunContext | null {
    if (
      run.definitionId !== LIVE2D_LAYERS_STATE_ID ||
      !isSupportedLive2DLayersDefinitionVersion(run.definitionVersion) ||
      run.scope.kind !== LIVE2D_DOCUMENT_AGENT_SCOPE
    ) {
      return null
    }
    const context = run.context
    if (!isRecord(context) || context.documentKind !== 'layers') return null
    const documentId = stringOf(context.documentId)
    const projectVersionId = stringOf(context.projectVersionId)
    const intent = stringOf(context.intent)
    const source = context.source === 'auto' ? 'auto' : context.source === 'agent' ? 'agent' : null
    const boardReferences = boardReferenceAssetsSchema.safeParse(context.boardReferenceAssets ?? [])
    const baseContentHash = stringOf(run.baseHashes.live2dDocument)
    let facialPlan: FacialExpressionPlan | null = null
    if (context.facialPlan !== undefined && context.facialPlan !== null) {
      const parsedPlan = facialExpressionPlanSchema.safeParse(context.facialPlan)
      if (!parsedPlan.success) return null
      facialPlan = parsedPlan.data
    }
    if (
      documentId === null ||
      documentId !== run.scope.id ||
      projectVersionId === null ||
      intent === null ||
      source === null ||
      !boardReferences.success ||
      baseContentHash === null
    ) {
      return null
    }
    return {
      projectVersionId,
      documentId,
      intent,
      source,
      boardReferenceAssets: boardReferences.data,
      facialPlan,
      baseContentHash
    }
  }

  private parseOutput(run: AgentRunRecord) {
    const output = run.output
    if (
      !isRecord(output) ||
      output.kind !== 'proposal' ||
      output.proposalSchema !== LIVE2D_LAYER_STATE_PROPOSAL_SCHEMA
    ) {
      return null
    }
    const parsed = live2dLayerStateOutputSchema.safeParse(output.payload)
    if (!parsed.success) return null
    if (
      hashCanonical(parsed.data) !== output.proposalHash &&
      hashCanonical(output.payload) !== output.proposalHash
    ) {
      return null
    }
    return parsed.data
  }
}
