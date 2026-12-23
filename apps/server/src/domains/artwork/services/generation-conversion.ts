import type Database from 'better-sqlite3'
import { hashCanonical } from '@agent2live/contracts'
import { archivedGenerationRequestSchema, generationRequestSchema } from '../generation-request'

export type GenerationConversionSkipReason =
  | 'request_invalid'
  | 'request_hash_mismatch'
  | 'source_invalid'
  | 'source_generation_missing'
  | 'content_hash_mismatch'
  | 'candidate_mismatch'
  | 'fork_source_mismatch'

export interface GenerationConversionSkip {
  kind: 'generation' | 'art_version' | 'fork'
  id: string
  reason: GenerationConversionSkipReason
}

export interface GenerationRequestHashMapping {
  generationId: string
  legacyRequestHash: string
  requestHash: string
}

export interface ArtVersionHashMapping {
  artVersionId: string
  generationId: string
  legacyContentHash: string
  canonicalContentHash: string
}

export interface GenerationConversionReport {
  mode: 'preflight' | 'apply'
  /** 写入 generationId 请求载荷的任务数。 */
  generations: number
  /** 缺少模型依据、保留原始字节只读归档的任务 ID。 */
  archived: string[]
  /** 核对通过的不可变原画版本数。 */
  artVersions: number
  /** 核对通过的候选关联数。 */
  candidates: number
  /** 核对通过的分叉引用数。 */
  forks: number
  /** 旧请求哈希到新请求哈希的对照。 */
  requestHashMappings: GenerationRequestHashMapping[]
  /** 不可变原画来源的已存哈希与新格式哈希对照。 */
  artVersionHashMappings: ArtVersionHashMapping[]
  skipped: GenerationConversionSkip[]
}

interface GenerationRow {
  id: string
  request_json: string
  request_hash: string
  legacy_request_hash: string | null
}

interface GenerationUpdate {
  id: string
  requestJson: string
  requestHash: string
  legacyRequestHash: string
}

interface GenerationInfo {
  id: string
  legacyRequestHash: string
  requestHash: string
  archived: boolean
}

interface ArtVersionRow {
  id: string
  art_project_id: string
  parent_version_id: string | null
  origin_version_id: string | null
  prompt_version_id: string
  artwork_asset_id: string
  generation_job_id: string | null
  source_kind: 'generated' | 'manual_upload' | 'fork_seed'
  source_json: string
  validation_json: string
  canvas_transform_json: string
  content_hash: string
}

interface CandidateRow {
  id: string
  generation_job_id: string
  asset_id: string
  status: 'ready' | 'accepted' | 'rejected' | 'expired'
  accepted_art_version_id: string | null
}

interface ForkRow {
  id: string
  source_kind: 'prompt_version' | 'art_version'
  source_version_id: string
  source_hash: string
}

interface AssetRow {
  id: string
  sha256: string
}

interface Plan {
  updates: GenerationUpdate[]
  report: GenerationConversionReport
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(raw)
    return isRecord(value) ? value : null
  } catch {
    return null
  }
}

function withoutRequestHash(value: Record<string, unknown>): Record<string, unknown> {
  const base: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    if (key !== 'requestHash') base[key] = entry
  }
  return base
}

/** 读取指定字段名的载荷主体（去掉 requestHash），缺失字段或混用两种字段名时返回 null。 */
function requestBaseWith(
  value: Record<string, unknown>,
  key: 'generationId' | 'generationJobId'
): Record<string, unknown> | null {
  const other = key === 'generationId' ? 'generationJobId' : 'generationId'
  if (!Object.hasOwn(value, key) || Object.hasOwn(value, other)) return null
  return withoutRequestHash(value)
}

function skipOf(
  kind: GenerationConversionSkip['kind'],
  id: string,
  reason: GenerationConversionSkipReason
): GenerationConversionSkip {
  return { kind, id, reason }
}

function planGeneration(row: GenerationRow): {
  info?: GenerationInfo
  update?: GenerationUpdate
  skip?: GenerationConversionSkip
} {
  const value = parseJsonObject(row.request_json)
  if (value === null) return { skip: skipOf('generation', row.id, 'request_invalid') }
  const currentBase = requestBaseWith(value, 'generationId')
  if (currentBase !== null) {
    const requestHash = hashCanonical(currentBase)
    const parsed = generationRequestSchema.safeParse({ ...currentBase, requestHash })
    if (!parsed.success || value['requestHash'] !== requestHash || row.request_hash !== requestHash) {
      return { skip: skipOf('generation', row.id, 'request_hash_mismatch') }
    }
    return {
      info: {
        id: row.id,
        legacyRequestHash: row.legacy_request_hash ?? requestHash,
        requestHash,
        archived: false
      }
    }
  }
  const legacyBase = requestBaseWith(value, 'generationJobId')
  if (legacyBase === null) return { skip: skipOf('generation', row.id, 'request_invalid') }
  const legacyHash = hashCanonical(legacyBase)
  if (value['requestHash'] !== legacyHash || row.request_hash !== legacyHash) {
    return { skip: skipOf('generation', row.id, 'request_hash_mismatch') }
  }
  const canonicalBase: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(legacyBase)) {
    canonicalBase[key === 'generationJobId' ? 'generationId' : key] = entry
  }
  const requestHash = hashCanonical(canonicalBase)
  const converted = generationRequestSchema.safeParse({ ...canonicalBase, requestHash })
  if (converted.success) {
    return {
      info: { id: row.id, legacyRequestHash: legacyHash, requestHash, archived: false },
      update: {
        id: row.id,
        requestJson: JSON.stringify(converted.data),
        requestHash,
        legacyRequestHash: legacyHash
      }
    }
  }
  if (archivedGenerationRequestSchema.safeParse(value).success) {
    return { info: { id: row.id, legacyRequestHash: legacyHash, requestHash: legacyHash, archived: true } }
  }
  return { skip: skipOf('generation', row.id, 'request_invalid') }
}

function originVersionIdOf(row: ArtVersionRow, artById: Map<string, ArtVersionRow>): string {
  if (row.origin_version_id !== null) return row.origin_version_id
  const parent = row.parent_version_id === null ? undefined : artById.get(row.parent_version_id)
  if (parent) return parent.origin_version_id ?? parent.id
  return row.id
}

interface ArtHashInput {
  generationKey: 'generationId' | 'generationJobId'
  generationId: string
  generationRequestHash: string
  assetId: string
  sha256: string
  promptVersionId: string
  parentVersionId: string | null
  originVersionId: string
  source: Record<string, unknown>
  validation: Record<string, unknown>
  canvasTransform: Record<string, unknown>
}

function artVersionHash(input: ArtHashInput): string {
  return hashCanonical({
    schemaVersion: 'art-version/2',
    artwork: { assetId: input.assetId, sha256: input.sha256 },
    promptVersionId: input.promptVersionId,
    [input.generationKey]: input.generationId,
    generationRequestHash: input.generationRequestHash,
    parentVersionId: input.parentVersionId,
    originVersionId: input.originVersionId,
    sourceKind: 'generated',
    source: input.source,
    validation: input.validation,
    canvasTransform: input.canvasTransform
  })
}

interface ArtSourceFields {
  source: Record<string, unknown>
  legacySource: boolean
  generationId: string
  candidateId: string
  requestHash: string
}

function readArtSource(row: ArtVersionRow): ArtSourceFields | null {
  const source = parseJsonObject(row.source_json)
  if (!source || source['schemaVersion'] !== 'art-source/1' || source['kind'] !== 'generation_candidate') {
    return null
  }
  const legacySource = Object.hasOwn(source, 'generationJobId')
  if (legacySource === Object.hasOwn(source, 'generationId')) return null
  const generationId = legacySource ? source['generationJobId'] : source['generationId']
  const candidateId = source['candidateId']
  const requestHash = source['generationRequestHash']
  if (
    typeof generationId !== 'string' ||
    typeof candidateId !== 'string' ||
    typeof requestHash !== 'string' ||
    row.generation_job_id !== generationId
  ) {
    return null
  }
  return { source, legacySource, generationId, candidateId, requestHash }
}

function candidateMatches(
  row: ArtVersionRow,
  generationId: string,
  candidate: CandidateRow | undefined
): boolean {
  if (!candidate) return false
  if (candidate.generation_job_id !== generationId) return false
  if (candidate.asset_id !== row.artwork_asset_id) return false
  return candidate.accepted_art_version_id === null || candidate.accepted_art_version_id === row.id
}

interface ArtHashContext {
  generationId: string
  assetId: string
  sha256: string
  promptVersionId: string
  parentVersionId: string | null
  originVersionId: string
  validation: Record<string, unknown>
  canvasTransform: Record<string, unknown>
}

function artHashContext(
  row: ArtVersionRow,
  generationId: string,
  assets: Map<string, AssetRow>,
  artById: Map<string, ArtVersionRow>
): ArtHashContext | null {
  const asset = assets.get(row.artwork_asset_id)
  const validation = parseJsonObject(row.validation_json)
  const canvasTransform = parseJsonObject(row.canvas_transform_json)
  if (!asset || !validation || !canvasTransform) return null
  return {
    generationId,
    assetId: row.artwork_asset_id,
    sha256: asset.sha256,
    promptVersionId: row.prompt_version_id,
    parentVersionId: row.parent_version_id,
    originVersionId: originVersionIdOf(row, artById),
    validation,
    canvasTransform
  }
}

interface VerifiedArtVersion {
  mapping?: ArtVersionHashMapping
  skip?: GenerationConversionSkip
}

function verifyArtVersion(
  row: ArtVersionRow,
  infoById: Map<string, GenerationInfo>,
  candidates: Map<string, CandidateRow>,
  assets: Map<string, AssetRow>,
  artById: Map<string, ArtVersionRow>
): VerifiedArtVersion {
  const fields = readArtSource(row)
  if (fields === null) return { skip: skipOf('art_version', row.id, 'source_invalid') }
  const info = infoById.get(fields.generationId)
  if (!info) return { skip: skipOf('art_version', row.id, 'source_generation_missing') }
  const expectedRequestHash = fields.legacySource ? info.legacyRequestHash : info.requestHash
  if (fields.requestHash !== expectedRequestHash) {
    return { skip: skipOf('art_version', row.id, 'request_hash_mismatch') }
  }
  if (!candidateMatches(row, fields.generationId, candidates.get(fields.candidateId))) {
    return { skip: skipOf('art_version', row.id, 'candidate_mismatch') }
  }
  const context = artHashContext(row, fields.generationId, assets, artById)
  if (context === null) return { skip: skipOf('art_version', row.id, 'source_invalid') }
  const stored = artVersionHash({
    ...context,
    generationKey: fields.legacySource ? 'generationJobId' : 'generationId',
    generationRequestHash: fields.requestHash,
    source: fields.source
  })
  if (stored !== row.content_hash) {
    return { skip: skipOf('art_version', row.id, 'content_hash_mismatch') }
  }
  const canonicalSource = {
    schemaVersion: 'art-source/1',
    kind: 'generation_candidate',
    candidateId: fields.candidateId,
    generationId: fields.generationId,
    generationRequestHash: info.requestHash
  }
  const canonicalContentHash = artVersionHash({
    ...context,
    generationKey: 'generationId',
    generationRequestHash: info.requestHash,
    source: canonicalSource
  })
  return {
    mapping: {
      artVersionId: row.id,
      generationId: fields.generationId,
      legacyContentHash: row.content_hash,
      canonicalContentHash
    }
  }
}

function planForks(
  db: Database.Database,
  artById: Map<string, ArtVersionRow>,
  report: GenerationConversionReport
): void {
  const forks = db
    .prepare('select id, source_kind, source_version_id, source_hash from project_forks order by id')
    .all() as ForkRow[]
  const promptHash = db.prepare('select content_hash from prompt_versions where id = ?')
  for (const fork of forks) {
    const sourceHash =
      fork.source_kind === 'art_version'
        ? artById.get(fork.source_version_id)?.content_hash
        : fork.source_kind === 'prompt_version'
          ? (promptHash.get(fork.source_version_id) as { content_hash: string } | undefined)?.content_hash
          : undefined
    if (sourceHash !== fork.source_hash) {
      report.skipped.push(skipOf('fork', fork.id, 'fork_source_mismatch'))
      continue
    }
    report.forks += 1
  }
}

function planGenerations(
  db: Database.Database,
  infoById: Map<string, GenerationInfo>,
  report: GenerationConversionReport
): GenerationUpdate[] {
  const updates: GenerationUpdate[] = []
  const rows = db
    .prepare('select id, request_json, request_hash, legacy_request_hash from generation_jobs order by id')
    .all() as GenerationRow[]
  for (const row of rows) {
    const planned = planGeneration(row)
    if (planned.skip !== undefined) {
      report.skipped.push(planned.skip)
      continue
    }
    const info = planned.info!
    infoById.set(info.id, info)
    if (info.archived) report.archived.push(info.id)
    if (info.legacyRequestHash !== info.requestHash) {
      report.requestHashMappings.push({
        generationId: info.id,
        legacyRequestHash: info.legacyRequestHash,
        requestHash: info.requestHash
      })
    }
    if (planned.update !== undefined) updates.push(planned.update)
  }
  report.generations = updates.length
  return updates
}

function mapById<T extends { id: string }>(rows: T[]): Map<string, T> {
  return new Map(rows.map((row) => [row.id, row]))
}

function planArtVersions(
  db: Database.Database,
  infoById: Map<string, GenerationInfo>,
  report: GenerationConversionReport
): Map<string, ArtVersionRow> {
  const assets = mapById(db.prepare('select id, sha256 from assets').all() as AssetRow[])
  const candidates = mapById(
    db
      .prepare(
        'select id, generation_job_id, asset_id, status, accepted_art_version_id from generation_candidates'
      )
      .all() as CandidateRow[]
  )
  const artRows = db
    .prepare(
      `select id, art_project_id, parent_version_id, origin_version_id, prompt_version_id,
              artwork_asset_id, generation_job_id, source_kind, source_json, validation_json,
              canvas_transform_json, content_hash
       from art_versions order by id`
    )
    .all() as ArtVersionRow[]
  const artById = mapById(artRows)
  for (const row of artRows) {
    if (row.source_kind !== 'generated') continue
    const verified = verifyArtVersion(row, infoById, candidates, assets, artById)
    if (verified.skip !== undefined) {
      report.skipped.push(verified.skip)
      continue
    }
    report.artVersions += 1
    report.candidates += 1
    if (verified.mapping !== undefined) report.artVersionHashMappings.push(verified.mapping)
  }
  return artById
}

function buildPlan(db: Database.Database): Plan {
  const report: GenerationConversionReport = {
    mode: 'preflight',
    generations: 0,
    archived: [],
    artVersions: 0,
    candidates: 0,
    forks: 0,
    requestHashMappings: [],
    artVersionHashMappings: [],
    skipped: []
  }
  const infoById = new Map<string, GenerationInfo>()
  const updates = planGenerations(db, infoById, report)
  const artById = planArtVersions(db, infoById, report)
  planForks(db, artById, report)
  return { updates, report }
}

/** 预检只统计请求改写、归档保留与来源哈希对照，不写入数据库。 */
export function preflightGenerationConversion(db: Database.Database): GenerationConversionReport {
  return buildPlan(db).report
}

/**
 * 一次性把升级前生图请求统一到 generationId：
 * - 带有效模型选择的旧请求改写字段名并按新键重算 requestHash，旧哈希记入 legacy_request_hash 对照；
 * - 缺少模型依据的旧请求保留原始字节，列为只读归档，不猜测模型；
 * - 不可变原画版本保留原始 source_json 与 content_hash，核对请求哈希、候选关联与分叉引用；
 * - 第二次运行没有待写回字段时返回零改写，不修改已转换的行。
 */
export function applyGenerationConversion(db: Database.Database): GenerationConversionReport {
  const plan = buildPlan(db)
  if (plan.updates.length > 0) {
    const update = db.prepare(
      `update generation_jobs
       set request_json = ?, request_hash = ?, legacy_request_hash = ?
       where id = ?`
    )
    const write = db.transaction(() => {
      for (const item of plan.updates) {
        update.run(item.requestJson, item.requestHash, item.legacyRequestHash, item.id)
      }
    })
    write()
  }
  return { ...plan.report, mode: 'apply' }
}
