import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import type Database from 'better-sqlite3'
import { z } from 'zod'
import {
  hashCanonical,
  isId,
  live2dLayerDocumentStateSchema,
  live2dRigDocumentStateSchema,
  newId,
  type Live2DStage,
  type ModelBuildDto,
  type StartModelBuildInput
} from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'
import type { EventStore } from '../../../platform/events/store'
import type { JobEngine } from '../../../platform/jobs/engine'
import type { JobDefinition, JobHandlerContext } from '../../../platform/jobs/types'
import type { AuditService } from '../../../platform/services/audit'
import type { AssetService } from '../../../platform/services/assets'
import type { BlobStore } from '../../../platform/services/blobs'
import type { Clock } from '../../../platform/services/clock'
import type { IdempotencyService } from '../../../platform/services/idempotency'
import type { RequestIds } from '../../../platform/services/request-ids'
import type { Live2DBuildService } from '../builds'
import type { Live2DDocumentService } from '../documents'
import { composeLayerDocumentPsd } from '../layers/compose-psd'
import type { PsdAssetService } from '../layers/psd-assets'
import { boundPsdLayerPixels } from './layer-psd-pixels'
import { readVersionRigDocument, assertVersionRigReadyForBuild } from './rig-document'
import { BinderBuildError, type BinderAdapter, type BinderEvidence } from './binder'

export const LIVE2D_MODEL_BUILD_JOB_TYPE = 'live2d.model_build'

/** 冻结的 binderVersion 表示发起构建的绑定管线；真实 PSD2Live 版本留在运行证据里。 */
export const PSD2LIVE_BINDER_VERSION = 'psd2live'

const BUILD_ALLOWED_STAGES: ReadonlySet<Live2DStage> = new Set(['psd', 'rig', 'handoff_ready', 'handed_off'])

const MAX_PARTIAL_FILES = 100

const buildPayloadSchema = z
  .object({
    buildId: z.string().regex(/^bld_[0-9A-HJKMNP-TV-Z]{26}$/)
  })
  .strict()

export type Live2DBuildJobPayload = z.infer<typeof buildPayloadSchema>

interface VersionRow {
  id: string
  stage: Live2DStage
}

export interface Live2DBuildJobServiceDeps {
  db: Database.Database
  clock: Clock
  audit: AuditService
  events: EventStore
  jobs: JobEngine
  idempotency: IdempotencyService
  builds: Live2DBuildService
  documents: Live2DDocumentService
  psdAssets: Pick<PsdAssetService, 'get' | 'ingest'>
  assets: Pick<AssetService, 'openContent'>
  blobs: BlobStore
  binder: BinderAdapter
  /** 每次构建独占 `<workRoot>/<buildId>`，失败目录保持原样。 */
  workRoot: string
}

function summarizeEvidence(evidence: BinderEvidence): {
  phases: BinderEvidence['phases']
  partialFiles: BinderEvidence['partialFiles']
  processExited: boolean
  binderVersion: string | null
  durationMs: number | null
} {
  return {
    phases: evidence.phases.slice(0, 20),
    partialFiles: evidence.partialFiles.slice(0, MAX_PARTIAL_FILES),
    processExited: evidence.processExited,
    binderVersion: evidence.binderVersion,
    durationMs: evidence.finishedAt === null ? null : Math.max(0, evidence.finishedAt - evidence.startedAt)
  }
}

/** 失败归因只保留稳定码、阶段与有界文件描述；运行目录由构建标识推导。 */
function failureFromError(error: unknown): {
  status: 'failed' | 'unknown_outcome'
  code: string
  details: Record<string, unknown>
  evidence?: {
    phases?: BinderEvidence['phases']
    partialFiles?: BinderEvidence['partialFiles']
    processExited?: boolean
    binderVersion?: string | null
    durationMs?: number
  }
} {
  if (error instanceof BinderBuildError) {
    const summary = summarizeEvidence(error.evidence)
    const durationMs = summary.durationMs
    return {
      status: error.code === 'LIVE2D_BINDER_TIMEOUT' ? 'unknown_outcome' : 'failed',
      code: error.code,
      details: error.details,
      evidence: {
        phases: summary.phases,
        partialFiles: summary.partialFiles,
        processExited: summary.processExited,
        binderVersion: summary.binderVersion,
        ...(durationMs === null ? {} : { durationMs })
      }
    }
  }
  if (error instanceof AppError) {
    return { status: 'failed', code: error.code, details: error.details }
  }
  return { status: 'failed', code: 'SYS_INTERNAL', details: {} }
}

/**
 * 构建启动只创建持久任务与冻结快照；Binder 在任务执行时独占运行目录，
 * 产物先静态校验再归档，成功只停留在 validation_pending。
 */
export class Live2DBuildJobService {
  constructor(private readonly deps: Live2DBuildJobServiceDeps) {}

  async start(
    projectVersionId: string,
    input: StartModelBuildInput,
    idempotencyKey: string,
    ids: RequestIds
  ): Promise<{ buildId: string; jobId: string }> {
    const result = this.deps.idempotency.run(
      `live2d.modelBuild.start:${projectVersionId}`,
      idempotencyKey,
      hashCanonical({ projectVersionId, input }),
      () => {
        const version = this.requireVersion(projectVersionId)
        if (!BUILD_ALLOWED_STAGES.has(version.stage)) {
          throw new AppError('REQUEST_INVALID', {
            reason: `version stage does not allow a model build: ${version.stage}`
          })
        }
        const view = readVersionRigDocument(this.deps.documents, projectVersionId)
        const layerPsdAssetId = view.layerState?.bindingReadyPsdAssetId ?? null
        if (layerPsdAssetId === null) {
          throw new AppError('REQUEST_INVALID', {
            reason: 'layer document has no binding-ready PSD'
          })
        }
        if (layerPsdAssetId !== input.bindingReadyPsdAssetId) {
          throw new AppError('REQUEST_INVALID', {
            reason: 'binding-ready PSD does not match layer document'
          })
        }
        assertVersionRigReadyForBuild(this.deps.documents, projectVersionId)

        const buildId = newId('modelBuild')
        const job = this.deps.jobs.enqueue({
          type: LIVE2D_MODEL_BUILD_JOB_TYPE,
          payload: { buildId },
          idempotencyKey: `live2d.model_build:${buildId}`
        })
        const build = this.deps.builds.freeze(
          projectVersionId,
          {
            buildId,
            bindingReadyPsdAssetId: input.bindingReadyPsdAssetId,
            canvasTransform: input.canvasTransform,
            binderVersion: PSD2LIVE_BINDER_VERSION,
            jobId: job.id
          },
          ids
        )
        return { status: 202, body: { buildId: build.id, jobId: job.id } }
      }
    )
    return result.response.body as { buildId: string; jobId: string }
  }

  list(projectVersionId: string): ModelBuildDto[] {
    return this.deps.builds.list(projectVersionId)
  }

  async run(context: JobHandlerContext<Live2DBuildJobPayload>): Promise<unknown> {
    const buildId = context.payload.buildId
    const ids: RequestIds = { requestId: context.jobId, traceId: context.jobId }
    const build = this.deps.builds.get(buildId)
    if (build.status !== 'queued') {
      return { buildId, status: build.status, skipped: true }
    }
    this.deps.builds.markRunning(buildId, ids)
    const psdAssetId = build.bindingReadyPsdAssetId
    if (psdAssetId === null) {
      const error = new AppError('REQUEST_INVALID', { reason: 'binder build has no PSD asset' })
      this.deps.builds.fail(buildId, failureFromError(error), ids)
      throw error
    }

    try {
      const project = live2dRigDocumentStateSchema.parse(build.rigState).psd2live
      const psdBytes = project
        ? this.deps.blobs.openRead(project.sha256)
        : await this.psdBytesOf(build, psdAssetId)
      const workDir = join(this.deps.workRoot, buildId)
      await mkdir(workDir, { recursive: true })
      context.progress(5, 'binder')
      const result = await this.deps.binder.build({
        psdBytes,
        archive: project !== undefined,
        rigState: build.rigState,
        workDir,
        signal: context.signal
      })
      context.progress(80, 'validate')
      const completed = this.deps.builds.complete(buildId, result, ids)
      context.progress(100, 'validation_pending')
      return { buildId, status: completed.status }
    } catch (error) {
      const failure = failureFromError(error)
      try {
        this.deps.builds.fail(buildId, failure, ids)
      } catch {
        // 构建行已被其他路径收敛时保留原始失败原因。
      }
      throw error
    }
  }

  /**
   * 图层文档按当前状态合成 PSD；缺少原生像素的图层从绑定 PSD 的解析元数据重建，
   * 元数据缺失原生像素时先按当前解析器重解析。无法忠实重建后续编辑时失败，禁止回退原始 PSD。
   */
  private async psdBytesOf(build: ModelBuildDto, psdAssetId: string): Promise<Uint8Array> {
    const parsed = live2dLayerDocumentStateSchema.safeParse(build.layerState)
    if (!parsed.success) {
      throw new AppError('REQUEST_INVALID', { reason: 'build layer state is invalid' })
    }
    const state = parsed.data
    return composeLayerDocumentPsd(
      {
        assets: this.deps.assets,
        resolveMissingPixels: await boundPsdLayerPixels(this.deps, state, psdAssetId)
      },
      state
    )
  }

  private requireVersion(projectVersionId: string): VersionRow {
    if (!isId('live2dProjectVersion', projectVersionId)) {
      throw new AppError('RESOURCE_NOT_FOUND', { resource: 'live2dProjectVersion' })
    }
    const row = this.deps.db
      .prepare('select id, stage from live2d_project_versions where id = ?')
      .get(projectVersionId) as VersionRow | undefined
    if (!row) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'live2dProjectVersion' })
    return row
  }
}

export function createLive2DBuildJob(service: Live2DBuildJobService): JobDefinition<Live2DBuildJobPayload> {
  return {
    type: LIVE2D_MODEL_BUILD_JOB_TYPE,
    payloadSchema: buildPayloadSchema,
    sideEffect: 'non_idempotent',
    maxAttempts: 1,
    timeoutMs: 20 * 60_000,
    run: (context) => service.run(context)
  }
}
