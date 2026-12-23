import { join } from 'node:path'
import type Database from 'better-sqlite3'
import {
  createLive2DRigDocumentState,
  hashCanonical,
  live2dLayerDocumentStateSchema,
  type Live2DRigDocumentState
} from '@agent2live/contracts'
import type { AssetService } from '../../platform/services/assets'
import { readVerifiedContentAddressedFile } from '../../platform/services/content-addressed-file'
import { decodePngRgba, encodePngRgba } from './layers/mask-png'
import { hashLive2DDocumentState } from './state'

const PENDING_RUN_STATUSES = [
  'queued',
  'running',
  'waiting_approval',
  'waiting_user',
  'waiting_child'
] as const

const SHA256_PATTERN = /^[0-9a-f]{64}$/

export interface Live2DDocumentConversionSkip {
  kind: 'rigDocument' | 'editRun' | 'run'
  id: string
  reason: string
}

export interface Live2DDocumentConversionReport {
  mode: 'preflight' | 'apply'
  rigDocuments: number
  selectionMasks: number
  clearedSelections: number
  editRunContexts: number
  runContexts: number
  skipped: Live2DDocumentConversionSkip[]
}

export interface Live2DDocumentConversionDeps {
  dataDir: string
  assets: Pick<AssetService, 'getAsset' | 'openContent' | 'ingestVerifiedPng'>
}

interface FrozeLayerGeometry {
  width: number
  height: number
  items: Map<string, readonly [number, number, number, number]>
}

interface SelectionConvertJob {
  key: string
  maskAssetId: string
  maskWidth: number
  maskHeight: number
  originX: number
  originY: number
  canvasWidth: number
  canvasHeight: number
  sourceRef: string
}

type SelectionDecision =
  | { kind: 'none' }
  | { kind: 'normalize' }
  | { kind: 'convert'; job: SelectionConvertJob }
  | { kind: 'clear'; maskAssetId: string | null; reason: string }

interface EditRunDecision {
  id: string
  context: Record<string, unknown>
  decision: SelectionDecision
}

interface RunDecision {
  id: string
  definitionId: string
  definitionVersion: string
  scopeKind: string
  scopeId: string
  status: string
  input: Record<string, unknown>
  decision: SelectionDecision
  pinnedRefs: string[]
}

interface RigUpdate {
  id: string
  stateJson: string
  contentHash: string
}

interface ConversionPlan {
  rigUpdates: RigUpdate[]
  editRuns: EditRunDecision[]
  runs: RunDecision[]
  skipped: Live2DDocumentConversionSkip[]
}

interface RunRow {
  id: string
  definitionId: string
  definitionVersion: string
  scopeKind: string
  scopeId: string
  status: string
  contextJson: string
  inputHash: string
}

interface StoredRunContext {
  input: unknown
  snapshotRef: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function tryParse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return null
  }
}

function parseStoredRunContext(json: string): StoredRunContext | null {
  const parsed = tryParse(json)
  if (!isRecord(parsed) || !('input' in parsed) || !('baseHashes' in parsed)) return null
  return { input: parsed.input, snapshotRef: parsed.snapshotRef }
}

function assetFactsOf(
  db: Database.Database,
  assetId: string
): { mediaType: string; width: number | null; height: number | null } | null {
  const row = db.prepare('select media_type, width, height from assets where id = ?').get(assetId) as
    | { media_type: string; width: number | null; height: number | null }
    | undefined
  if (row === undefined) return null
  return { mediaType: row.media_type, width: row.width, height: row.height }
}

function loadFrozenGeometry(
  dataDir: string,
  snapshotRef: unknown,
  cache: Map<string, FrozeLayerGeometry | null>
): FrozeLayerGeometry | null {
  if (!isRecord(snapshotRef)) return null
  const artifactId = snapshotRef.artifactId
  if (typeof artifactId !== 'string' || !SHA256_PATTERN.test(artifactId)) return null
  if (cache.has(artifactId)) return cache.get(artifactId) ?? null
  let geometry: FrozeLayerGeometry | null = null
  try {
    const bytes = readVerifiedContentAddressedFile({
      path: join(dataDir, 'agent-artifacts', artifactId),
      expectedSha256: artifactId
    })
    const snapshot = tryParse(bytes.toString('utf8'))
    const layers =
      isRecord(snapshot) && isRecord(snapshot.documents) && isRecord(snapshot.documents.layers)
        ? snapshot.documents.layers.state
        : undefined
    const parsed = live2dLayerDocumentStateSchema.safeParse(layers)
    if (parsed.success) {
      geometry = {
        width: parsed.data.width,
        height: parsed.data.height,
        items: new Map(parsed.data.items.map((item) => [item.id, item.bbox]))
      }
    }
  } catch {
    geometry = null
  }
  cache.set(artifactId, geometry)
  return geometry
}

function localMaskDecision(
  frozen: FrozeLayerGeometry,
  maskId: string,
  layerField: string,
  asset: { width: number; height: number },
  sourceRef: string
): SelectionDecision {
  const bbox = frozen.items.get(layerField)
  if (bbox === undefined) return { kind: 'clear', maskAssetId: maskId, reason: 'selection_layer_missing' }
  const width = bbox[2] - bbox[0]
  const height = bbox[3] - bbox[1]
  if (width <= 0 || height <= 0 || asset.width !== width || asset.height !== height) {
    return { kind: 'clear', maskAssetId: maskId, reason: 'selection_mask_size_mismatch' }
  }
  return {
    kind: 'convert',
    job: {
      key: `${maskId}:${layerField}`,
      maskAssetId: maskId,
      maskWidth: width,
      maskHeight: height,
      originX: bbox[0],
      originY: bbox[1],
      canvasWidth: frozen.width,
      canvasHeight: frozen.height,
      sourceRef
    }
  }
}

function unpositionedMaskDecision(
  maskId: string,
  layerField: unknown,
  asset: { width: number; height: number },
  frozen: FrozeLayerGeometry
): SelectionDecision {
  if (layerField !== undefined && layerField !== null) {
    return { kind: 'clear', maskAssetId: maskId, reason: 'selection_layer_invalid' }
  }
  if (asset.width === frozen.width && asset.height === frozen.height) return { kind: 'normalize' }
  return { kind: 'clear', maskAssetId: maskId, reason: 'selection_origin_unreliable' }
}

function planSelection(
  db: Database.Database,
  context: Record<string, unknown>,
  geometry: () => FrozeLayerGeometry | null,
  sourceRef: string
): SelectionDecision {
  const maskId = stringOf(context.selectionMaskAssetId)
  const hasLayerField = Object.hasOwn(context, 'selectionLayerId')
  const layerField = context.selectionLayerId
  if (maskId === null) {
    return hasLayerField && layerField !== null ? { kind: 'normalize' } : { kind: 'none' }
  }
  if (hasLayerField && layerField === null) return { kind: 'none' }
  const asset = assetFactsOf(db, maskId)
  if (
    asset === null ||
    !asset.mediaType.startsWith('image/') ||
    asset.width === null ||
    asset.height === null
  ) {
    return { kind: 'clear', maskAssetId: maskId, reason: 'selection_asset_unavailable' }
  }
  const frozen = geometry()
  if (frozen === null) return { kind: 'clear', maskAssetId: maskId, reason: 'frozen_snapshot_unavailable' }
  const sized = { width: asset.width, height: asset.height }
  if (typeof layerField === 'string') return localMaskDecision(frozen, maskId, layerField, sized, sourceRef)
  return unpositionedMaskDecision(maskId, layerField, sized, frozen)
}

/** 旧绑定文档只保存过依赖字段；未绑定或损坏的依赖值一律收回，不猜测显式 schema 损坏的文档。 */
function normalizeLegacyRigState(state: Record<string, unknown>): Live2DRigDocumentState {
  const needsRebind = typeof state['needsRebind'] === 'boolean' ? state['needsRebind'] : true
  const sourceLayerContentHash =
    needsRebind === false &&
    typeof state['sourceLayerContentHash'] === 'string' &&
    SHA256_PATTERN.test(state['sourceLayerContentHash'])
      ? state['sourceLayerContentHash']
      : null
  const binderStateAssetId =
    typeof state['binderStateAssetId'] === 'string' &&
    state['binderStateAssetId'].length > 0 &&
    state['binderStateAssetId'].length <= 64
      ? state['binderStateAssetId']
      : null
  return {
    ...createLive2DRigDocumentState(),
    needsRebind,
    sourceLayerContentHash,
    binderStateAssetId
  }
}

function runContextHash(row: RunRow, input: Record<string, unknown>): string {
  return hashCanonical({
    definitionId: row.definitionId,
    definitionVersion: row.definitionVersion,
    scope: { kind: row.scopeKind, id: row.scopeId },
    context: input
  })
}

function pinnedRefsOf(input: Record<string, unknown>): string[] {
  const raw = input['pinnedConstraints']
  if (!Array.isArray(raw)) return []
  const ids: string[] = []
  for (const entry of raw) {
    if (!isRecord(entry)) continue
    const mask = entry['selectionMaskAssetId']
    if (typeof mask === 'string' && mask.length > 0 && !ids.includes(mask)) ids.push(mask)
  }
  return ids
}

function rewritePinnedConstraints(
  input: Record<string, unknown>,
  maskMap: ReadonlyMap<string, string | null>
): Record<string, unknown> | null {
  const raw = input['pinnedConstraints']
  if (!Array.isArray(raw)) return null
  let changed = false
  const next = raw.map((entry) => {
    if (!isRecord(entry)) return entry
    const mask = entry['selectionMaskAssetId']
    if (typeof mask !== 'string' || !maskMap.has(mask)) return entry
    changed = true
    return { ...entry, selectionMaskAssetId: maskMap.get(mask) ?? null }
  })
  return changed ? { ...input, pinnedConstraints: next } : null
}

function rewriteSelection(
  context: Record<string, unknown>,
  decision: SelectionDecision,
  resolvedMaskId: string | null
): Record<string, unknown> | null {
  if (decision.kind === 'none') return null
  if (decision.kind === 'normalize') return { ...context, selectionLayerId: null }
  if (decision.kind === 'convert') {
    return { ...context, selectionMaskAssetId: resolvedMaskId, selectionLayerId: null }
  }
  return { ...context, selectionMaskAssetId: null, selectionLayerId: null }
}

function planRigUpdates(db: Database.Database, skipped: Live2DDocumentConversionSkip[]): RigUpdate[] {
  const rigRows = db
    .prepare(
      `select id, state_json from live2d_documents
       where kind = 'rig' and json_type(state_json, '$.schema') is null
       order by id`
    )
    .all() as Array<{ id: string; state_json: string }>
  const updates: RigUpdate[] = []
  for (const row of rigRows) {
    const parsed = tryParse(row.state_json)
    if (!isRecord(parsed)) {
      skipped.push({ kind: 'rigDocument', id: row.id, reason: 'state_malformed' })
      continue
    }
    const state = normalizeLegacyRigState(parsed)
    updates.push({
      id: row.id,
      stateJson: JSON.stringify(state),
      contentHash: hashLive2DDocumentState(state)
    })
  }
  return updates
}

function loadRunRows(db: Database.Database): {
  runsById: Map<string, RunRow>
  parsedRunContexts: Map<string, StoredRunContext>
} {
  const rows = db
    .prepare(
      `select id, definition_id, definition_version, scope_kind, scope_id, status,
              context_json, input_hash
       from agent_runs order by id`
    )
    .all() as Array<{
    id: string
    definition_id: string
    definition_version: string
    scope_kind: string
    scope_id: string
    status: string
    context_json: string
    input_hash: string
  }>
  const runsById = new Map<string, RunRow>()
  const parsedRunContexts = new Map<string, StoredRunContext>()
  for (const row of rows) {
    const run: RunRow = {
      id: row.id,
      definitionId: row.definition_id,
      definitionVersion: row.definition_version,
      scopeKind: row.scope_kind,
      scopeId: row.scope_id,
      status: row.status,
      contextJson: row.context_json,
      inputHash: row.input_hash
    }
    runsById.set(run.id, run)
    const stored = parseStoredRunContext(row.context_json)
    if (stored !== null) parsedRunContexts.set(run.id, stored)
  }
  return { runsById, parsedRunContexts }
}

function planEditRuns(
  db: Database.Database,
  dataDir: string,
  runsById: Map<string, RunRow>,
  parsedRunContexts: Map<string, StoredRunContext>,
  geometryCache: Map<string, FrozeLayerGeometry | null>,
  skipped: Live2DDocumentConversionSkip[]
): EditRunDecision[] {
  const rows = db
    .prepare('select id, agent_run_id, context_json from live2d_edit_runs order by id')
    .all() as Array<{ id: string; agent_run_id: string; context_json: string }>
  const editRuns: EditRunDecision[] = []
  for (const row of rows) {
    const context = tryParse(row.context_json)
    if (!isRecord(context)) continue
    const agentRun = runsById.get(row.agent_run_id)
    const stored = agentRun === undefined ? undefined : parsedRunContexts.get(row.agent_run_id)
    const decision = planSelection(
      db,
      context,
      () => loadFrozenGeometry(dataDir, stored?.snapshotRef, geometryCache),
      `live2d-selection-mask-conversion:editRun:${row.id}`
    )
    if (decision.kind === 'none') continue
    if (agentRun !== undefined && isPending(agentRun.status)) {
      skipped.push({ kind: 'editRun', id: row.id, reason: 'pending_run' })
      continue
    }
    editRuns.push({ id: row.id, context, decision })
  }
  return editRuns
}

function planRuns(
  db: Database.Database,
  dataDir: string,
  runsById: Map<string, RunRow>,
  parsedRunContexts: Map<string, StoredRunContext>,
  geometryCache: Map<string, FrozeLayerGeometry | null>
): RunDecision[] {
  const runs: RunDecision[] = []
  for (const run of runsById.values()) {
    const stored = parsedRunContexts.get(run.id)
    if (stored === undefined || !isRecord(stored.input)) continue
    const input = stored.input as Record<string, unknown>
    const decision = planSelection(
      db,
      input,
      () => loadFrozenGeometry(dataDir, stored.snapshotRef, geometryCache),
      `live2d-selection-mask-conversion:run:${run.id}`
    )
    const pinnedRefs = pinnedRefsOf(input)
    if (decision.kind === 'none' && pinnedRefs.length === 0) continue
    runs.push({
      id: run.id,
      definitionId: run.definitionId,
      definitionVersion: run.definitionVersion,
      scopeKind: run.scopeKind,
      scopeId: run.scopeId,
      status: run.status,
      input,
      decision,
      pinnedRefs
    })
  }
  return runs
}

function buildPlan(db: Database.Database, dataDir: string): ConversionPlan {
  const skipped: Live2DDocumentConversionSkip[] = []
  const rigUpdates = planRigUpdates(db, skipped)
  const { runsById, parsedRunContexts } = loadRunRows(db)
  const geometryCache = new Map<string, FrozeLayerGeometry | null>()
  const editRuns = planEditRuns(db, dataDir, runsById, parsedRunContexts, geometryCache, skipped)
  const runs = planRuns(db, dataDir, runsById, parsedRunContexts, geometryCache)
  return { rigUpdates, editRuns, runs, skipped }
}

function addDecisionAffected(ids: Set<string>, decision: SelectionDecision): void {
  if (decision.kind === 'convert') ids.add(decision.job.maskAssetId)
  else if (decision.kind === 'clear' && decision.maskAssetId !== null) ids.add(decision.maskAssetId)
}

function affectedMaskIds(plan: ConversionPlan): Set<string> {
  const ids = new Set<string>()
  for (const editRun of plan.editRuns) addDecisionAffected(ids, editRun.decision)
  for (const run of plan.runs) {
    if (!isPending(run.status)) addDecisionAffected(ids, run.decision)
  }
  return ids
}

function isPending(status: string): boolean {
  return (PENDING_RUN_STATUSES as readonly string[]).includes(status)
}

function composeDocumentMask(
  decoded: { width: number; height: number; data: Buffer },
  job: SelectionConvertJob
): Buffer {
  const canvas = Buffer.alloc(job.canvasWidth * job.canvasHeight * 4)
  for (let y = 0; y < decoded.height; y += 1) {
    const targetY = job.originY + y
    if (targetY < 0 || targetY >= job.canvasHeight) continue
    for (let x = 0; x < decoded.width; x += 1) {
      const alpha = decoded.data[(y * decoded.width + x) * 4 + 3] ?? 0
      const targetX = job.originX + x
      if (alpha === 0 || targetX < 0 || targetX >= job.canvasWidth) continue
      const offset = (targetY * job.canvasWidth + targetX) * 4
      canvas[offset] = 255
      canvas[offset + 1] = 255
      canvas[offset + 2] = 255
      canvas[offset + 3] = alpha
    }
  }
  return canvas
}

function convertLocalMask(
  assets: Live2DDocumentConversionDeps['assets'],
  job: SelectionConvertJob
): string | null {
  try {
    const decoded = decodePngRgba(assets.openContent(job.maskAssetId).bytes)
    if (decoded === null || decoded.width !== job.maskWidth || decoded.height !== job.maskHeight) return null
    const bytes = encodePngRgba(job.canvasWidth, job.canvasHeight, composeDocumentMask(decoded, job))
    const ingested = assets.ingestVerifiedPng({
      bytes,
      width: job.canvasWidth,
      height: job.canvasHeight,
      sourceRef: job.sourceRef,
      modelRef: `live2d-selection-mask-conversion@${job.canvasWidth}x${job.canvasHeight}`
    })
    return ingested.asset.id
  } catch {
    return null
  }
}

interface ConversionOutcome {
  editRunUpdates: Array<{ id: string; contextJson: string }>
  runUpdates: Array<{ id: string; input: Record<string, unknown>; inputHash: string }>
  maskMap: Map<string, string | null>
  selectionMasks: number
  clearedSelections: number
  editRunContexts: number
  runContexts: number
  skipped: Live2DDocumentConversionSkip[]
}

interface ConversionState {
  assets: Live2DDocumentConversionDeps['assets'] | undefined
  maskMap: Map<string, string | null>
  resolvedByKey: Map<string, string | null>
  counters: { selectionMasks: number; clearedSelections: number }
}

function resolveConvertJob(state: ConversionState, job: SelectionConvertJob): string | null {
  if (state.resolvedByKey.has(job.key)) return state.resolvedByKey.get(job.key) ?? null
  const resolved = state.assets === undefined ? job.key : convertLocalMask(state.assets, job)
  state.resolvedByKey.set(job.key, resolved)
  if (resolved !== null) {
    state.counters.selectionMasks += 1
    state.maskMap.set(job.maskAssetId, resolved)
  }
  return resolved
}

function recordClear(state: ConversionState, maskAssetId: string | null): void {
  state.counters.clearedSelections += 1
  if (maskAssetId !== null && !state.maskMap.has(maskAssetId)) state.maskMap.set(maskAssetId, null)
}

function editRunUpdate(
  state: ConversionState,
  editRun: EditRunDecision
): { id: string; contextJson: string } | null {
  const { decision } = editRun
  if (decision.kind === 'clear') recordClear(state, decision.maskAssetId)
  if (decision.kind === 'convert') {
    const resolved = resolveConvertJob(state, decision.job)
    if (resolved === null) {
      // 遮罩字节无法解码或尺寸不符时按缺少可靠定位处理，要求重新选择。
      state.maskMap.set(decision.job.maskAssetId, null)
      state.counters.clearedSelections += 1
      return {
        id: editRun.id,
        contextJson: JSON.stringify({
          ...editRun.context,
          selectionMaskAssetId: null,
          selectionLayerId: null
        })
      }
    }
    return {
      id: editRun.id,
      contextJson: JSON.stringify(rewriteSelection(editRun.context, decision, resolved))
    }
  }
  const next = rewriteSelection(editRun.context, decision, null)
  return next === null ? null : { id: editRun.id, contextJson: JSON.stringify(next) }
}

function runUpdate(
  state: ConversionState,
  run: RunDecision
): { id: string; input: Record<string, unknown>; inputHash: string } | null {
  let resolved: string | null = null
  let selectionNext: Record<string, unknown> | null = null
  if (run.decision.kind === 'clear') recordClear(state, run.decision.maskAssetId)
  if (run.decision.kind === 'convert') {
    resolved = resolveConvertJob(state, run.decision.job)
    if (resolved === null) {
      state.maskMap.set(run.decision.job.maskAssetId, null)
      state.counters.clearedSelections += 1
      selectionNext = { ...run.input, selectionMaskAssetId: null, selectionLayerId: null }
    }
  }
  selectionNext ??= rewriteSelection(run.input, run.decision, resolved)
  const baseInput = selectionNext ?? run.input
  const nextInput = rewritePinnedConstraints(baseInput, state.maskMap) ?? baseInput
  if (nextInput === run.input) return null
  const row: RunRow = {
    id: run.id,
    definitionId: run.definitionId,
    definitionVersion: run.definitionVersion,
    scopeKind: run.scopeKind,
    scopeId: run.scopeId,
    status: run.status,
    contextJson: '',
    inputHash: ''
  }
  return { id: run.id, input: nextInput, inputHash: runContextHash(row, nextInput) }
}

function executePlan(
  plan: ConversionPlan,
  deps: { dataDir: string; assets?: Live2DDocumentConversionDeps['assets'] }
): ConversionOutcome {
  const state: ConversionState = {
    assets: deps.assets,
    maskMap: new Map<string, string | null>(),
    resolvedByKey: new Map<string, string | null>(),
    counters: { selectionMasks: 0, clearedSelections: 0 }
  }
  const editRunUpdates: ConversionOutcome['editRunUpdates'] = []
  for (const editRun of plan.editRuns) {
    const update = editRunUpdate(state, editRun)
    if (update !== null) editRunUpdates.push(update)
  }
  const runUpdates: ConversionOutcome['runUpdates'] = []
  const skipped = [...plan.skipped]
  const affected = affectedMaskIds(plan)
  for (const run of plan.runs) {
    if (isPending(run.status)) {
      const wouldChange = run.decision.kind !== 'none' || run.pinnedRefs.some((ref) => affected.has(ref))
      if (wouldChange) skipped.push({ kind: 'run', id: run.id, reason: 'pending_run' })
      continue
    }
    const update = runUpdate(state, run)
    if (update !== null) runUpdates.push(update)
  }
  return {
    editRunUpdates,
    runUpdates,
    maskMap: state.maskMap,
    selectionMasks: state.counters.selectionMasks,
    clearedSelections: state.counters.clearedSelections,
    editRunContexts: editRunUpdates.length,
    runContexts: runUpdates.length,
    skipped
  }
}

/** 预检只计算转换结果与计数，不写入数据库也不生成资产。 */
export function preflightLive2DDocumentConversion(
  db: Database.Database,
  deps: { dataDir: string }
): Live2DDocumentConversionReport {
  const plan = buildPlan(db, deps.dataDir)
  const outcome = executePlan(plan, { dataDir: deps.dataDir })
  return {
    mode: 'preflight',
    rigDocuments: plan.rigUpdates.length,
    selectionMasks: outcome.selectionMasks,
    clearedSelections: outcome.clearedSelections,
    editRunContexts: outcome.editRunContexts,
    runContexts: outcome.runContexts,
    skipped: outcome.skipped
  }
}

/**
 * 一次性迁移退出正常执行路径的历史数据：修复依赖字段残缺的绑定文档并保留行版本；
 * 用冻结图层原点把旧局部选区 mask 偏移到文档坐标，缺少可靠定位时清空选区要求重新选择。
 * 第二次运行没有待转换记录时返回全零结果，不重复生成资产或改写已转换的行。
 */
export function applyLive2DDocumentConversion(
  db: Database.Database,
  deps: Live2DDocumentConversionDeps
): Live2DDocumentConversionReport {
  const plan = buildPlan(db, deps.dataDir)
  const outcome = executePlan(plan, deps)
  const updateRig = db.prepare('update live2d_documents set state_json = ?, content_hash = ? where id = ?')
  const updateEditRun = db.prepare('update live2d_edit_runs set context_json = ? where id = ?')
  const updateRun = db.prepare('update agent_runs set context_json = ?, input_hash = ? where id = ?')
  const write = db.transaction(() => {
    for (const row of plan.rigUpdates) updateRig.run(row.stateJson, row.contentHash, row.id)
    for (const row of outcome.editRunUpdates) updateEditRun.run(row.contextJson, row.id)
    for (const row of outcome.runUpdates) {
      const existing = db.prepare('select context_json from agent_runs where id = ?').get(row.id) as
        | { context_json: string }
        | undefined
      if (existing === undefined) continue
      const parsed = tryParse(existing.context_json)
      if (!isRecord(parsed)) continue
      const nextContext = { ...parsed, input: row.input }
      updateRun.run(JSON.stringify(nextContext), row.inputHash, row.id)
    }
  })
  write()
  return {
    mode: 'apply',
    rigDocuments: plan.rigUpdates.length,
    selectionMasks: outcome.selectionMasks,
    clearedSelections: outcome.clearedSelections,
    editRunContexts: outcome.editRunContexts,
    runContexts: outcome.runContexts,
    skipped: outcome.skipped
  }
}
