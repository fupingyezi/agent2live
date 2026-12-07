import type { FastifyInstance, FastifyRequest } from 'fastify'
import {
  markModelHandoffReadyInputSchema,
  recordModelStageValidationInputSchema,
  startLive2DRigAgentRunInputSchema,
  startModelBuildInputSchema
} from '@agent2live/contracts'
import { AppError } from '../platform/errors'
import { etagFor, parseIfMatch } from '../platform/http/conditional'
import type { Live2DBuildService } from '../live2d/builds'
import type { Live2DBuildJobService } from '../live2d/rig/binder-job'
import { MODEL_IMPORT_MAX_ARCHIVE_BYTES, type ExternalModelImportService } from '../live2d/rig/model-import'
import type { ModelPreviewService } from '../live2d/rig/preview-service'
import type { RigAgentService } from '../live2d/rig/rig-agent-service'
import { idsOf, requireIdempotencyKey } from '../platform/routes/helpers'
import { mapMultipartError, readMultipart, type UploadedPart } from '../platform/routes/multipart'

export interface Live2DRigRouteDeps {
  live2dBuildJobs: Live2DBuildJobService
  live2dBuilds: Live2DBuildService
  live2dModelImports: Pick<ExternalModelImportService, 'importZipWithStatus'>
  live2dModelPreviews: ModelPreviewService
  live2dRigAgent: Pick<RigAgentService, 'start' | 'listCandidates'>
}

function ifMatch(request: FastifyRequest): number {
  const value = request.headers['if-match']
  return parseIfMatch(Array.isArray(value) ? value[0] : value)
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
    const input = markModelHandoffReadyInputSchema.parse(request.body ?? {})
    const body = deps.live2dBuilds.markHandoffReady(id, input.buildId, expected, idsOf(request))
    reply.header('etag', etagFor(body.rowVersion))
    return body
  })
}
