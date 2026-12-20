import type { FastifyInstance, FastifyRequest } from 'fastify'
import {
  markHandoffReadyInputSchema,
  recordModelStageValidationInputSchema,
  startLive2DRigAgentRunInputSchema,
  startModelBuildInputSchema
} from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'
import { etagFor, ifMatchHeader, parseIfMatch } from '../../../platform/http/conditional'
import type { Live2DBuildService } from '../builds'
import type { Live2DBuildJobService } from '../rig/binder-job'
import { MODEL_IMPORT_MAX_ARCHIVE_BYTES, type ExternalModelImportService } from '../rig/model-import'
import type { ModelPreviewService } from '../rig/preview-service'
import type { Live2DDocumentService } from '../documents'
import type { RigPreviewAdapter } from '../rig/preview-adapter'
import { readVersionRigDocument } from '../rig/rig-document'
import type { RigAgentService } from '../rig/rig-agent-service'
import { idsOf, requireIdempotencyKey } from '../../../platform/routes/helpers'
import { mapMultipartError, readMultipart, type UploadedPart } from '../../../platform/routes/multipart'

export interface Live2DRigRouteDeps {
  live2dBuildJobs: Live2DBuildJobService
  live2dBuilds: Live2DBuildService
  live2dModelImports: Pick<ExternalModelImportService, 'importZipWithStatus'>
  live2dModelPreviews: ModelPreviewService
  live2dRigPreview: RigPreviewAdapter
  live2dDocuments: Live2DDocumentService
  live2dRigAgent: Pick<RigAgentService, 'start' | 'listCandidates'>
}

function ifMatch(request: FastifyRequest): number {
  return parseIfMatch(ifMatchHeader(request))
}

/** 归档上传上限在 multipart 层直接拒绝，其余读取错误沿用统一的请求错误映射。 */
async function readImportArchive(request: FastifyRequest): Promise<UploadedPart> {
  try {
    const parsed = await readMultipart(request, {
      maxFiles: 1,
      maxFileBytes: MODEL_IMPORT_MAX_ARCHIVE_BYTES,
      fileSizeLimit: MODEL_IMPORT_MAX_ARCHIVE_BYTES
    })
    const part = parsed.files.get('file')
    if (!part) throw new AppError('REQUEST_INVALID', { reason: 'expected field file' })
    return part
  } catch (error) {
    if (error instanceof Error && error.message === 'FILE_TOO_LARGE') {
      throw new AppError('PAYLOAD_TOO_LARGE', { limitBytes: MODEL_IMPORT_MAX_ARCHIVE_BYTES })
    }
    mapMultipartError(error)
  }
}

/** 构建端点只创建任务与冻结快照；Binder、校验与归档都在持久任务里完成。 */
export function registerLive2DRigRoutes(app: FastifyInstance, deps: Live2DRigRouteDeps): void {
  const versionBuilds = '/api/v1/live2d-project-versions/:id/builds'

  app.post(versionBuilds, async (request, reply) => {
    const { id } = request.params as { id: string }
    const key = requireIdempotencyKey(request)
    const input = startModelBuildInputSchema.parse(request.body ?? {})
    const body = await deps.live2dBuildJobs.start(id, input, key, idsOf(request))
    reply.status(202).header('location', `/api/v1/model-builds/${body.buildId}`)
    return body
  })

  app.get(versionBuilds, async (request) => {
    const { id } = request.params as { id: string }
    return { items: deps.live2dBuildJobs.list(id) }
  })

  // 外部模型包在同一请求内完成解压与静态校验；重复幂等键与同一归档返回 200 与既有构建。
  app.post('/api/v1/live2d-project-versions/:id/model-imports', async (request, reply) => {
    const { id } = request.params as { id: string }
    const key = requireIdempotencyKey(request)
    const part = await readImportArchive(request)
    const result = await deps.live2dModelImports.importZipWithStatus(id, part.bytes, key, idsOf(request))
    reply.status(result.replayed ? 200 : 201).header('location', `/api/v1/model-builds/${result.buildId}`)
    return { buildId: result.buildId, artifactId: result.artifactId, jobId: result.jobId }
  })

  app.get('/api/v1/model-builds/:id', async (request, reply) => {
    const { id } = request.params as { id: string }
    const body = deps.live2dBuilds.get(id)
    reply.header('etag', etagFor(body.rowVersion))
    return body
  })

  app.get('/api/v1/model-builds/:id/preview', async (request) => {
    const { id } = request.params as { id: string }
    return deps.live2dModelPreviews.get(id)
  })

  app.post('/api/v1/model-builds/:id/stage-validation', async (request, reply) => {
    const { id } = request.params as { id: string }
    const expected = ifMatch(request)
    const input = recordModelStageValidationInputSchema.parse(request.body ?? {})
    const body = deps.live2dBuilds.recordStageValidation(id, input, expected, idsOf(request))
    reply.header('etag', etagFor(body.rowVersion))
    return body
  })

  registerRigBindingRoutes(app, deps)

  // 绑定助手按文档启动：意图、目标部件与基底版本随运行冻结，UI 只消费通用运行事件。
  app.post('/api/v1/live2d-documents/:id/rig-agent-runs', async (request, reply) => {
    const { id } = request.params as { id: string }
    const key = requireIdempotencyKey(request)
    const input = startLive2DRigAgentRunInputSchema.parse(request.body ?? {})
    const body = await deps.live2dRigAgent.start(id, input, key)
    reply.status(202)
    return body
  })

  app.get('/api/v1/live2d-documents/:id/rig-agent-runs', async (request) => {
    const { id } = request.params as { id: string }
    return { items: deps.live2dRigAgent.listCandidates(id) }
  })

  app.post('/api/v1/live2d-project-versions/:id/handoff-ready', async (request, reply) => {
    const { id } = request.params as { id: string }
    const expected = ifMatch(request)
    const input = markHandoffReadyInputSchema.parse(request.body ?? {})
    const body = deps.live2dBuilds.markHandoffReady(id, input.buildId, expected, idsOf(request))
    reply.header('etag', etagFor(body.rowVersion))
    return body
  })
}

function registerRigBindingRoutes(app: FastifyInstance, deps: Live2DRigRouteDeps) {
  app.get('/api/v1/live2d/rig-capabilities', async () => {
    return {
      ...((await deps.live2dRigPreview.availability?.()) ?? {
        available: false,
        reason: 'preview_unsupported'
      }),
      requiresProject: deps.live2dRigPreview.requiresProject === true
    }
  })

  app.post('/api/v1/live2d-documents/:id/bind', async (request, reply) => {
    const { id } = request.params as { id: string }
    const expected = ifMatch(request)
    const doc = deps.live2dDocuments.get(id)
    if (doc.kind !== 'rig') throw new AppError('REQUEST_INVALID', { reason: 'expected rig document' })
    if (doc.rowVersion !== expected)
      throw new AppError('ROW_VERSION_CONFLICT', { expected, actual: doc.rowVersion })
    const version = doc.live2dProjectVersionId
    const view = readVersionRigDocument(deps.live2dDocuments, version)
    if (!deps.live2dRigPreview.bind)
      throw new AppError('LIVE2D_BINDER_UNAVAILABLE', { reason: 'binding_unsupported' })
    const controller = new AbortController()
    const onClose = () => controller.abort()
    reply.raw.once('close', onClose)
    try {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(180000)])
      const state = await deps.live2dRigPreview.bind(version, view.layerDocument.contentHash, signal)
      signal.throwIfAborted()
      const current = readVersionRigDocument(deps.live2dDocuments, version)
      if (current.layerDocument.contentHash !== view.layerDocument.contentHash)
        throw new AppError('ROW_VERSION_CONFLICT', {
          expected: view.layerDocument.rowVersion,
          actual: current.layerDocument.rowVersion
        })
      const bound = deps.live2dDocuments.applyEdit(
        id,
        { state, source: 'manual', editRunId: null },
        expected,
        idsOf(request)
      )
      reply.header('etag', etagFor(bound.rowVersion))
      return bound
    } finally {
      reply.raw.off('close', onClose)
    }
  })
}
