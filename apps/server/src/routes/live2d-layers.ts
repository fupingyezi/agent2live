import type { FastifyInstance } from 'fastify'
import { AppError } from '../errors'
import { PSD_LIMITS } from '../live2d/layers/psd-parser'
import type { Live2DLayerImportService } from '../live2d/layers/layer-imports'
import { idsOf } from './helpers'
import { mapMultipartError, readMultipart } from './multipart'

export interface Live2DLayerRouteDeps {
  live2dLayerImports: Pick<Live2DLayerImportService, 'startPsdImport'>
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
}
