import type { FastifyInstance } from 'fastify'
import {
  saveFacialPartsInputSchema,
  startLive2DLayerAgentRunInputSchema,
  startLive2DLayerStateRunInputSchema,
  startLive2DSeeThroughRunInputSchema
} from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'
import type { LayerAgentService } from '../layers/layer-agent-service'
import { PSD_LIMITS } from '../layers/psd-limits'
import type { Live2DLayerImportService } from '../layers/layer-imports'
import type { SeeThroughService } from '../layers/see-through-service'
import type { FacialExpressionResultService } from '../layers/facial-expression-results'
import type { FacialPartsService } from '../layers/facial-parts-service'
import { idsOf, requireIdempotencyKey } from '../../../platform/routes/helpers'
import { mapMultipartError, readMultipart } from '../../../platform/routes/multipart'

export interface Live2DLayerRouteDeps {
  live2dLayerImports: Pick<Live2DLayerImportService, 'startPsdImport'>
  live2dLayerAgent: Pick<LayerAgentService, 'start' | 'startState' | 'listCandidates'>
  live2dSeeThrough: Pick<SeeThroughService, 'start' | 'listCandidates' | 'listRuns' | 'availableModes'>
  live2dFacialResults: Pick<FacialExpressionResultService, 'listForDocument'>
  live2dFacialParts: Pick<FacialPartsService, 'view' | 'save'>
}

/** 读取上限略高于解析上限，让超限字节数能在服务层得到精确报告而不是被静默截断。 */
const PSD_UPLOAD_LIMIT = PSD_LIMITS.maxBytes + 1

function psdBytesLimitExceeded(): AppError {
  return new AppError('LIVE2D_PSD_LIMIT_EXCEEDED', {
    limit: 'bytes',
    value: PSD_UPLOAD_LIMIT,
    max: PSD_LIMITS.maxBytes
  })
}

/** PSD 上传把 multipart 层的大小拒绝映射回稳定的 PSD 限制错误，其余按通用上传错误处理。 */
function mapPsdUploadError(error: unknown): never {
  if (error instanceof AppError) throw error
  if (error instanceof Error && error.message === 'FILE_TOO_LARGE') throw psdBytesLimitExceeded()
  const code = (error as { code?: unknown }).code
  if (code === 'FST_REQ_FILE_TOO_LARGE') throw psdBytesLimitExceeded()
  mapMultipartError(error)
}

export function registerLive2DLayerRoutes(app: FastifyInstance, deps: Live2DLayerRouteDeps): void {
  const seeThroughRuns = '/api/v1/live2d-project-versions/:id/layers/see-through-runs'
  const seeThroughModes = '/api/v1/live2d-project-versions/:id/layers/see-through-modes'
  const candidates = '/api/v1/live2d-project-versions/:id/layers/candidates'
  const layerRuns = '/api/v1/live2d-project-versions/:id/layers/runs'

  app.post('/api/v1/live2d-project-versions/:id/layers/psd', async (request, reply) => {
    const { id } = request.params as { id: string }
    let parsed: Awaited<ReturnType<typeof readMultipart>>
    try {
      parsed = await readMultipart(request, {
        maxFiles: 1,
        maxFileBytes: PSD_UPLOAD_LIMIT,
        fileSizeLimit: PSD_UPLOAD_LIMIT
      })
    } catch (error) {
      mapPsdUploadError(error)
    }
    const part = parsed.files.get('file')
    if (!part) throw new AppError('REQUEST_INVALID', { reason: 'expected field file' })
    const body = await deps.live2dLayerImports.startPsdImport(
      id,
      { bytes: part.bytes, originalName: part.filename },
      idsOf(request)
    )
    reply.status(202)
    return body
  })

  // 远程分解不阻塞请求：只创建共享运行并立即返回，候选与审批状态由运行事件驱动。
  app.post(seeThroughRuns, async (request, reply) => {
    const { id } = request.params as { id: string }
    const key = requireIdempotencyKey(request)
    const input = startLive2DSeeThroughRunInputSchema.parse(request.body ?? {})
    const body = await deps.live2dSeeThrough.start(id, input, key, idsOf(request))
    reply.status(202)
    return body
  })

  app.get(candidates, async (request) => {
    const { id } = request.params as { id: string }
    return { items: deps.live2dSeeThrough.listCandidates(id) }
  })

  // 可用模式只镜像部署配置，不暴露地址或凭据；页面据此隐藏未配置的分解服务。
  app.get(seeThroughModes, async (request) => {
    const { id } = request.params as { id: string }
    return { modes: deps.live2dSeeThrough.availableModes(id) }
  })

  // 运行发现用于刷新后恢复：只返回图层文档范围内的最近运行摘要。
  app.get(layerRuns, async (request) => {
    const { id } = request.params as { id: string }
    return { items: await deps.live2dSeeThrough.listRuns(id) }
  })

  // 图层助手按文档启动：用户意图、选区与目标层随运行冻结，UI 之后只消费通用运行事件。
  app.post('/api/v1/live2d-documents/:id/layer-agent-runs', async (request, reply) => {
    const { id } = request.params as { id: string }
    const key = requireIdempotencyKey(request)
    const input = startLive2DLayerAgentRunInputSchema.parse(request.body ?? {})
    const body = await deps.live2dLayerAgent.start(id, input, key)
    reply.status(202)
    return body
  })

  // 图层状态与补层请求复用同一候选集合：一次运行可拆分出多个独立结果。
  app.post('/api/v1/live2d-documents/:id/layer-state-runs', async (request, reply) => {
    const { id } = request.params as { id: string }
    const key = requireIdempotencyKey(request)
    const input = startLive2DLayerStateRunInputSchema.parse(request.body ?? {})
    const body = await deps.live2dLayerAgent.startState(id, input, key)
    reply.status(202)
    return body
  })

  app.get('/api/v1/live2d-documents/:id/layer-agent-runs', async (request) => {
    const { id } = request.params as { id: string }
    return { items: deps.live2dLayerAgent.listCandidates(id) }
  })

  app.get('/api/v1/live2d-documents/:id/facial-expression-results', async (request) => {
    const { id } = request.params as { id: string }
    const query = request.query as { runId?: unknown }
    const agentRunId = typeof query.runId === 'string' && query.runId.length > 0 ? query.runId : undefined
    return {
      items: deps.live2dFacialResults.listForDocument(id, agentRunId === undefined ? {} : { agentRunId })
    }
  })

  app.get('/api/v1/live2d-documents/:id/facial-parts', async (request) => {
    const { id } = request.params as { id: string }
    return deps.live2dFacialParts.view(id)
  })

  app.put('/api/v1/live2d-documents/:id/facial-parts', async (request) => {
    const { id } = request.params as { id: string }
    const input = saveFacialPartsInputSchema.parse(request.body ?? {})
    return deps.live2dFacialParts.save(id, input)
  })
}
