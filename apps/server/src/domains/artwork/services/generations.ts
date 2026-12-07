import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import {
  newId,
  type ArtProjectStage,
  type ArtworkGenerationResult,
  type CreateGenerationInput,
  type GenerationCandidateDto,
  type GenerationDto as ContractGenerationDto
} from '@agent2live/contracts'
import type { ImageProvider } from '@agent2live/providers'
import { AppError } from '../../../platform/errors'
import { withEvents } from '../../../platform/services/events-buffer'
import { compilePrompt } from '../../prompt'
import { generationRequestDisplaySchema, planReferences } from '../generation-request'
import type { GenerationRequest, GenerationRequestDisplay, PreparedGeneration } from '../generation-request'
import type { AssetService } from '../../../platform/services/assets'
import type { AuditService } from '../../../platform/services/audit'
import type { Clock } from '../../../platform/services/clock'
import type { EventStore } from '../../../platform/events/store'
import type { ProviderConnectionService } from '../../provider'
import type { ProjectService } from '../../character'
import type { PromptVersionService } from '../../prompt'
import type { RequestIds } from '../../../platform/services/request-ids'
import type { ArtVersionService } from './art-versions'
import type { JobStatus } from '../../../platform/jobs/types'

export interface GenerationServiceDeps {
  db: Database.Database
  clock: Clock
  projects: ProjectService
  versions: PromptVersionService
  artVersions: ArtVersionService
  assets: AssetService
  connections: ProviderConnectionService
  audit: AuditService
  events: EventStore
}

interface GenerationRow {
  id: string
  art_project_id: string
  prompt_version_id: string
  base_art_version_id: string | null
  provider_connection_id: string | null
  request_json: string
  request_hash: string
  agent_run_id: string
  status: JobStatus
  attempts: number
  error_json: string | null
  checkpoint_json: string | null
  updated_at: number
  stage_before: string | null
  created_at: number
}

interface CandidateRow {
  id: string
  generation_job_id: string
  asset_id: string
  validation_json: string
  status: 'ready' | 'accepted' | 'rejected' | 'expired'
  accepted_art_version_id: string | null
  created_at: number
}

export type { GenerationCandidateDto }

export type GenerationDto = Omit<ContractGenerationDto, 'request'> & {
  request: GenerationRequestDisplay | null
}

function parseCheckpoint(json: string | null): { progress: number | null } {
  if (!json) return { progress: null }
  try {
    const value = JSON.parse(json) as { progress?: unknown }
    return { progress: typeof value.progress === 'number' ? value.progress : null }
  } catch {
    return { progress: null }
  }
}

function parseErrorCode(json: string | null): string | null {
  if (!json) return null
  try {
    const value = JSON.parse(json) as { code?: unknown }
    return typeof value.code === 'string' ? value.code : null
  } catch {
    return null
  }
}

function parseErrorMessage(json: string | null): string | null {
  if (!json) return null
  try {
    const value = JSON.parse(json) as { message?: unknown }
    return typeof value.message === 'string' ? value.message : null
  } catch {
    return null
  }
}

const STAGES: ReadonlySet<string> = new Set([
  'idea_draft',
  'prompt_draft',
  'prompt_ready',
  'generating',
  'candidate_review',
  'art_version_active',
  'live2d_pending',
  'blocked'
])

function parseStoredObject(json: string, field: string): Record<string, unknown> {
  let value: unknown
  try {
    value = JSON.parse(json)
  } catch {
    throw new AppError('SYS_INTERNAL', { reason: `${field} is not valid JSON` })
  }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new AppError('SYS_INTERNAL', { reason: `${field} is not an object` })
  }
  return value as Record<string, unknown>
}

/** Provider failures must never spill raw messages into persisted rows. */
export class GenerationService {
  constructor(private readonly deps: GenerationServiceDeps) {}

  prepare(projectId: string, input: CreateGenerationInput): PreparedGeneration {
    const project = this.deps.projects.getWritable(projectId)
    const version = this.deps.versions.get(projectId, input.promptVersionId)
    const connection = this.deps.connections.getRow(input.providerConnectionId)
    if (!connection.enabled) {
      throw new AppError('PROVIDER_NOT_CONFIGURED', { connectionId: connection.id })
    }
    // Ark connections keep the legacy chat kind while their catalog holds image models.
    const selection = this.deps.connections.resolveModel(connection.id, 'image', input.modelId)
    const image = selection.capabilities.image
    if (!image) {
      throw new AppError('PROVIDER_CAPABILITY_UNSUPPORTED', { capability: 'image' })
    }

    if (input.count > image.maxCount) {
      throw new AppError('REQUEST_INVALID', { reason: `count must be <= ${image.maxCount}` })
    }
    const size = input.size ?? image.sizes[0]!
    if (!image.sizes.includes(size)) {
      throw new AppError('REQUEST_INVALID', { reason: `unsupported size ${size}` })
    }
    const seed = input.seed ?? null
    if (seed !== null && !image.supportsSeed) {
      throw new AppError('PROVIDER_CAPABILITY_UNSUPPORTED', { capability: 'image.seed' })
    }

    const compiled = compilePrompt(version.state, image)
    if (compiled.promptLength > image.maxPromptChars) {
      throw new AppError('PROMPT_LENGTH_EXCEEDS_LIMIT', {
        length: compiled.promptLength,
        limit: image.maxPromptChars
      })
    }
    const baseArtVersionId = input.baseArtVersionId ?? project.activeVersionId
    if (input.baseArtVersionId !== undefined && input.baseArtVersionId !== project.activeVersionId) {
      throw new AppError('ART_ACTIVE_VERSION_CHANGED', {
        expected: project.activeVersionId,
        actual: input.baseArtVersionId
      })
    }
    const baseArtVersion =
      baseArtVersionId === null ? null : this.deps.artVersions.get(projectId, baseArtVersionId)
    const references = [...version.references]
    if (input.includeBaseArtworkReference) {
      if (!baseArtVersion) {
        throw new AppError('REQUEST_INVALID', { reason: 'base artwork is not available' })
      }
      if (!references.some((reference) => reference.assetId === baseArtVersion.artworkAssetId)) {
        // reference plan 的契约上限也是 14；不要用超过它的模型能力值绕过 schema。
        const capacity = Math.min(image.maxReferenceImages, 14)
        if (references.length >= capacity) {
          throw new AppError('REQUEST_INVALID', { reason: 'reference budget is full' })
        }
        references.push({
          assetId: baseArtVersion.artworkAssetId,
          role: 'identity_reference',
          note: '当前立绘',
          weight: 1,
          locked: false
        })
      }
    }
    const referencePlan = planReferences({
      references,
      limit: image.maxReferenceImages
    })
    for (const reference of referencePlan.requested) {
      this.deps.assets.getAsset(reference.assetId)
    }
    const warnings = [...new Set([...compiled.warnings, ...referencePlan.warnings])]

    return {
      artProjectId: projectId,
      promptVersionId: version.id,
      baseArtVersionId,
      providerConnectionId: connection.id,
      model: selection,
      promptContentHash: version.contentHash,
      compiled: { ...compiled, warnings },
      referenceAssetIds: referencePlan.sentAssetIds,
      references: referencePlan,
      count: input.count,
      size,
      seed
    }
  }

  createAgentRecord(request: GenerationRequest, agentRunId: string, ids: RequestIds): GenerationDto {
    const now = this.deps.clock.now()
    return withEvents(this.deps.db, this.deps.events, (events) => {
      const project = this.deps.db
        .prepare('select stage from art_projects where id = ?')
        .get(request.artProjectId) as { stage: string } | undefined
      if (!project) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'art_project' })
      const stageBefore = project.stage === 'generating' ? null : project.stage
      this.deps.db
        .prepare(
          `insert into generation_jobs
           (id, art_project_id, prompt_version_id, base_art_version_id, provider_connection_id,
            request_json, request_hash, agent_run_id, status, attempts, updated_at,
            stage_before, created_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, 'running', 1, ?, ?, ?)`
        )
        .run(
          request.generationJobId,
          request.artProjectId,
          request.promptVersionId,
          request.baseArtVersionId,
          request.providerConnectionId,
          JSON.stringify(request),
          request.requestHash,
          agentRunId,
          now,
          stageBefore,
          now
        )
      this.deps.db
        .prepare(
          `update art_projects set stage = 'generating', updated_at = ?, row_version = row_version + 1 where id = ?`
        )
        .run(now, request.artProjectId)
      this.deps.audit.append({
        actor: { kind: 'local-user' },
        action: 'generation.created',
        targetType: 'generation_job',
        targetId: request.generationJobId,
        outcome: 'success',
        requestId: ids.requestId,
        traceId: ids.traceId,
        metadata: {
          sourceVersionId: request.promptVersionId,
          baseArtVersionId: request.baseArtVersionId,
          providerConnectionId: request.providerConnectionId,
          referenceCount: request.referenceAssetIds.length,
          referenceMode: request.references.mode,
          referenceSetHash: request.references.fingerprint,
          referenceDroppedCount: request.references.droppedAssetIds.length
        }
      })
      events.append({
        type: 'generation.created',
        scopeKind: 'project',
        scopeId: request.artProjectId,
        payload: { generationId: request.generationJobId, agentRunId },
        requestId: ids.requestId,
        traceId: ids.traceId
      })
      return this.get(request.generationJobId)
    })
  }

  get(generationId: string): GenerationDto {
    const row = this.deps.db.prepare('select * from generation_jobs where id = ?').get(generationId) as
      | GenerationRow
      | undefined
    if (!row) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'generation' })
    const candidateRows = this.deps.db
      .prepare('select * from generation_candidates where generation_job_id = ? order by created_at, id')
      .all(generationId) as CandidateRow[]
    const assets = this.deps.assets.listByIds(candidateRows.map((candidate) => candidate.asset_id))
    const byId = new Map(assets.map((asset) => [asset.id, asset]))
    const checkpoint = parseCheckpoint(row.checkpoint_json)
    let request: GenerationRequestDisplay | null = null
    try {
      // 展示用 schema 容忍升级前没有 model 的历史行；入队/执行仍用严格 schema。
      request = generationRequestDisplaySchema.parse(JSON.parse(row.request_json))
    } catch {
      request = null
    }
    return {
      id: row.id,
      artProjectId: row.art_project_id,
      promptVersionId: row.prompt_version_id,
      baseArtVersionId: row.base_art_version_id,
      providerConnectionId: row.provider_connection_id,
      modelId: request?.model?.modelId ?? null,
      agentRunId: row.agent_run_id,
      status: row.status,
      attempts: row.attempts,
      errorCode: parseErrorCode(row.error_json),
      errorMessage: parseErrorMessage(row.error_json),
      progress: checkpoint.progress,
      count: request?.count ?? 1,
      size: request?.size ?? '',
      seed: request?.seed ?? null,
      droppedBlockIds: request?.compiled.droppedBlockIds ?? [],
      compiledWarnings: request?.compiled.warnings ?? [],
      request,
      requestHash: row.request_hash,
      candidates: candidateRows.map((candidate) => ({
        id: candidate.id,
        generationId: candidate.generation_job_id,
        assetId: candidate.asset_id,
        asset: byId.get(candidate.asset_id) ?? null,
        status: candidate.status,
        validation: parseStoredObject(candidate.validation_json, 'validation_json'),
        acceptedArtVersionId: candidate.accepted_art_version_id,
        createdAt: candidate.created_at
      })),
      createdAt: row.created_at,
      updatedAt: row.updated_at
    }
  }

  getByAgentRunId(agentRunId: string): GenerationDto {
    const row = this.deps.db
      .prepare('select id from generation_jobs where agent_run_id = ?')
      .get(agentRunId) as { id: string } | undefined
    if (!row) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'generation' })
    return this.get(row.id)
  }

  list(projectId: string, limit: number): { items: GenerationDto[] } {
    this.deps.projects.get(projectId)
    const rows = this.deps.db
      .prepare(
        `select id from generation_jobs
         where art_project_id = ?
         order by created_at desc
         limit ?`
      )
      .all(projectId, limit) as Array<{ id: string }>
    return { items: rows.map((row) => this.get(row.id)) }
  }

  discard(generationId: string, ids: RequestIds): GenerationDto {
    const generation = this.get(generationId)
    withEvents(this.deps.db, this.deps.events, (events) => {
      const changed = this.deps.db
        .prepare(
          `update generation_candidates
           set status = 'rejected'
           where generation_job_id = ? and status = 'ready'`
        )
        .run(generationId)
      if (changed.changes === 0) return
      this.deps.audit.append({
        actor: { kind: 'local-user' },
        action: 'generation.discarded',
        targetType: 'generation_job',
        targetId: generationId,
        outcome: 'success',
        requestId: ids.requestId,
        traceId: ids.traceId,
        metadata: { candidateCount: changed.changes }
      })
      events.append({
        type: 'generation.discarded',
        scopeKind: 'project',
        scopeId: generation.artProjectId,
        payload: { generationId, candidateCount: changed.changes },
        requestId: ids.requestId,
        traceId: ids.traceId
      })
    })
    return this.get(generationId)
  }

  async completeAgentGeneration(
    request: GenerationRequest,
    providerResult: Awaited<ReturnType<ImageProvider['generate']>>,
    agentRunId: string
  ): Promise<ArtworkGenerationResult> {
    const row = this.deps.db
      .prepare('select * from generation_jobs where id = ?')
      .get(request.generationJobId) as GenerationRow | undefined
    if (!row) throw new AppError('SYS_INTERNAL', { reason: 'generation row missing' })
    if (row.agent_run_id !== agentRunId || row.request_hash !== request.requestHash) {
      throw new AppError('SYS_INTERNAL', { reason: 'generation snapshot mismatch' })
    }
    const existing = this.deps.db
      .prepare('select id from generation_candidates where generation_job_id = ? order by created_at, id')
      .all(request.generationJobId) as Array<{ id: string }>
    if (existing.length > 0) {
      return {
        generationId: request.generationJobId,
        candidateIds: existing.map((item) => item.id),
        requestHash: request.requestHash,
        baseArtVersionId: request.baseArtVersionId,
        referenceAssetIds: request.referenceAssetIds
      }
    }
    const images = providerResult.images.slice(0, request.count)
    if (images.length === 0) {
      throw new AppError('ART_IMAGE_INVALID', { reasons: ['provider returned no images'] })
    }
    const ingested: Array<{
      candidateId: string
      assetId: string
      validation: Record<string, unknown>
    }> = []
    for (const [index, image] of images.entries()) {
      const sha256 = createHash('sha256').update(image.data).digest('hex')
      if (sha256 !== image.sha256) {
        throw new AppError('ART_IMAGE_INVALID', { reasons: ['sha256 mismatch'] })
      }
      if (image.width < 64 || image.height < 64 || image.width > 8192 || image.height > 8192) {
        throw new AppError('ART_IMAGE_INVALID', { reasons: ['dimension out of range'] })
      }
      let asset: Awaited<ReturnType<AssetService['ingestGenerated']>>
      try {
        asset = await this.deps.assets.ingestGenerated({
          bytes: image.data,
          mimeType: image.mimeType,
          sourceRef: `${request.generationJobId}:${index}`,
          modelRef: providerResult.model,
          requestId: agentRunId,
          traceId: agentRunId
        })
      } catch (error) {
        if (error instanceof AppError && error.code.startsWith('ASSET_')) {
          throw new AppError('ART_IMAGE_INVALID', { reasons: ['provider image could not be validated'] })
        }
        // Storage failures are internal; keep their raw messages out of job evidence.
        throw new AppError('SYS_INTERNAL')
      }
      ingested.push({
        candidateId: newId('generationCandidate'),
        assetId: asset.asset.id,
        validation: {
          width: image.width,
          height: image.height,
          mimeType: image.mimeType,
          sha256,
          providerRequestId: providerResult.providerRequestId,
          model: providerResult.model
        }
      })
    }

    const now = this.deps.clock.now()
    withEvents(this.deps.db, this.deps.events, (events) => {
      for (const candidate of ingested) {
        this.deps.db
          .prepare(
            `insert into generation_candidates
             (id, generation_job_id, asset_id, validation_json, status, accepted_art_version_id, created_at)
             values (?, ?, ?, ?, 'ready', null, ?)`
          )
          .run(
            candidate.candidateId,
            request.generationJobId,
            candidate.assetId,
            JSON.stringify(candidate.validation),
            now
          )
      }
      this.deps.db
        .prepare(
          `update art_projects set stage = 'candidate_review', updated_at = ?, row_version = row_version + 1 where id = ?`
        )
        .run(now, request.artProjectId)
      this.deps.db
        .prepare(
          `update generation_jobs
           set status = 'succeeded', checkpoint_json = ?, updated_at = ?
           where id = ?`
        )
        .run(JSON.stringify({ progress: 100 }), now, request.generationJobId)
      this.deps.audit.append({
        actor: { kind: 'system', component: 'image-generation' },
        action: 'generation.succeeded',
        targetType: 'generation_job',
        targetId: request.generationJobId,
        outcome: 'success',
        requestId: agentRunId,
        traceId: agentRunId,
        metadata: { candidateCount: ingested.length }
      })
      events.append({
        type: 'generation.succeeded',
        scopeKind: 'project',
        scopeId: request.artProjectId,
        payload: {
          generationId: request.generationJobId,
          candidateIds: ingested.map((candidate) => candidate.candidateId)
        },
        requestId: agentRunId,
        traceId: agentRunId
      })
    })
    return {
      generationId: request.generationJobId,
      candidateIds: ingested.map((candidate) => candidate.candidateId),
      requestHash: request.requestHash,
      baseArtVersionId: request.baseArtVersionId,
      referenceAssetIds: request.referenceAssetIds
    }
  }

  /** 工具失败时把生成记录和项目阶段收敛到可重试状态。 */
  failAgentGeneration(
    generationId: string,
    errorCode: string,
    errorMessage = errorCode,
    errorDetail: { status: number | null; providerCode: string | null } | null = null
  ): void {
    const generation = this.deps.db
      .prepare('select * from generation_jobs where id = ?')
      .get(generationId) as GenerationRow | undefined
    if (!generation) return
    const now = this.deps.clock.now()
    this.deps.db
      .prepare(
        `update generation_jobs
         set status = 'failed', error_json = ?, updated_at = ?
         where id = ? and status = 'running'`
      )
      .run(
        JSON.stringify({
          code: errorCode.slice(0, 80),
          message: errorMessage.slice(0, 1000),
          ...(errorDetail ? { status: errorDetail.status, providerCode: errorDetail.providerCode } : {})
        }),
        now,
        generationId
      )
    const project = this.deps.db
      .prepare('select id, stage, active_version_id, active_prompt_version_id from art_projects where id = ?')
      .get(generation.art_project_id) as
      | {
          id: string
          stage: string
          active_version_id: string | null
          active_prompt_version_id: string | null
        }
      | undefined
    if (!project || project.stage !== 'generating') return
    const stillActive = this.deps.db
      .prepare(
        `select 1
         from generation_jobs gj
         where gj.art_project_id = ? and gj.id <> ?
           and gj.status in ('queued', 'running')
         limit 1`
      )
      .get(project.id, generation.id)
    if (stillActive) return
    const stage = this.rollbackStage(generation, project)
    this.deps.db
      .prepare(
        `update art_projects set stage = ?, updated_at = ?, row_version = row_version + 1
         where id = ? and stage = 'generating'`
      )
      .run(stage, now, project.id)
  }

  private rollbackStage(
    generation: GenerationRow,
    project: {
      id: string
      active_version_id: string | null
      active_prompt_version_id: string | null
    }
  ): ArtProjectStage {
    if (
      generation.stage_before !== null &&
      generation.stage_before !== 'generating' &&
      STAGES.has(generation.stage_before)
    ) {
      return generation.stage_before as ArtProjectStage
    }
    if (project.active_version_id !== null) return 'art_version_active'
    const candidate = this.deps.db
      .prepare(
        `select 1
         from generation_candidates gc
         join generation_jobs gj on gj.id = gc.generation_job_id
         where gj.art_project_id = ?
         limit 1`
      )
      .get(project.id)
    if (candidate) return 'candidate_review'
    if (project.active_prompt_version_id !== null) return 'prompt_ready'
    return 'prompt_draft'
  }
}
