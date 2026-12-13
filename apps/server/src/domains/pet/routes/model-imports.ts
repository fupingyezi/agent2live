import type { FastifyInstance, FastifyRequest } from 'fastify'
import { AppError } from '../../../platform/errors'
import { idsOf, requireIdempotencyKey } from '../../../platform/routes/helpers'
import { mapMultipartError, readMultipart, type UploadedPart } from '../../../platform/routes/multipart'
import { MODEL_IMPORT_MAX_ARCHIVE_BYTES } from '../../live2d'
import type { PetModelImportService } from '../model-import'

export interface PetModelImportRouteDeps {
  modelImports: Pick<PetModelImportService, 'importZipWithStatus'>
}

async function readArchive(request: FastifyRequest): Promise<UploadedPart> {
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

export function registerPetModelImportRoutes(app: FastifyInstance, deps: PetModelImportRouteDeps): void {
  app.post('/api/v1/pet-model-imports', async (request, reply) => {
    const key = requireIdempotencyKey(request)
    const part = await readArchive(request)
    const result = await deps.modelImports.importZipWithStatus(part.bytes, key, idsOf(request))
    reply.status(result.replayed ? 200 : 201)
    return {
      importId: result.importId,
      artifactId: result.artifactId,
      displayName: result.displayName,
      entry: result.entry,
      capabilities: result.capabilities
    }
  })
}
