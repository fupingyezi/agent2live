import type { FastifyInstance, FastifyRequest } from 'fastify'
import {
  live2dBoardGenerateInputSchema,
  live2dBoardPromptInputSchema,
  live2dBoardPromptReplaceInputSchema
} from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'
import { etagFor, ifMatchHeader, parseIfMatch } from '../../../platform/http/conditional'
import type { Live2DDocumentService } from '../documents'
import type { Live2DEditRunService } from '../edit-runs'
import type { BoardGenerationService } from '../preparation/board-generation'
import type { BoardPromptService } from '../preparation/board-prompt'
import { idsOf, requireIdempotencyKey } from '../../../platform/routes/helpers'
import { mapMultipartError, readMultipart, UPLOAD_FILE_LIMIT } from '../../../platform/routes/multipart'

export interface Live2DPreparationRouteDeps {
  live2dBoardPrompt: BoardPromptService
  live2dBoardGeneration: BoardGenerationService
  live2dDocuments: Live2DDocumentService
  live2dEditRuns: Live2DEditRunService
}

function ifMatch(request: FastifyRequest): number {
  return parseIfMatch(ifMatchHeader(request))
}

function requirePreparationDocument(documents: Live2DDocumentService, documentId: string) {
  const document = documents.get(documentId)
  if (document.kind !== 'preparation') {
    throw new AppError('REQUEST_INVALID', { reason: 'route requires a preparation document' })
  }
  return document
}

/**
 * 角色板提示词、生成与来源上传的路由只做校验和转发：耗时发生在共享运行里，请求内不等 Provider。
 * 同一幂等键的重复创建由运行存储收敛，响应始终返回同一组运行标识。
 */
export function registerLive2DPreparationRoutes(
  app: FastifyInstance,
  deps: Live2DPreparationRouteDeps
): void {
  const editRuns = '/api/v1/live2d-documents/:id/edit-runs'
  const promptProposals = '/api/v1/live2d-documents/:id/preparation/prompt-proposals'
  const boardPrompt = '/api/v1/live2d-documents/:id/preparation/board-prompt'
  const boardGenerations = '/api/v1/live2d-documents/:id/preparation/board-generations'
  const sourceUploads = '/api/v1/live2d-documents/:id/preparation/source-uploads'

  app.get(editRuns, async (request) => {
    const { id } = request.params as { id: string }
    return { items: deps.live2dEditRuns.listForDocument(id) }
  })

  app.post(promptProposals, async (request, reply) => {
    const { id } = request.params as { id: string }
    const key = requireIdempotencyKey(request)
    const input = live2dBoardPromptInputSchema.parse(request.body)
    const document = requirePreparationDocument(deps.live2dDocuments, id)
    const body = await deps.live2dBoardPrompt.createProposal(
      document.live2dProjectVersionId,
      {
        feedback: input.feedback,
        ...(input.model === undefined ? {} : { model: input.model }),
        ...(input.sessionId === undefined ? {} : { sessionId: input.sessionId }),
        ...(input.causedByRunId === undefined ? {} : { causedByRunId: input.causedByRunId })
      },
      key,
      idsOf(request)
    )
    reply.status(202)
    return body
  })

  app.put(boardPrompt, async (request, reply) => {
    const { id } = request.params as { id: string }
    const expected = ifMatch(request)
    const input = live2dBoardPromptReplaceInputSchema.parse(request.body)
    const body = deps.live2dBoardPrompt.replaceManually(id, input.prompt, expected, idsOf(request))
    reply.header('etag', etagFor(body.rowVersion))
    return body
  })

  app.post(boardGenerations, async (request, reply) => {
    const { id } = request.params as { id: string }
    const key = requireIdempotencyKey(request)
    const input = live2dBoardGenerateInputSchema.parse(request.body)
    const body = await deps.live2dBoardGeneration.generate(id, input, key, idsOf(request))
    reply.status(202)
    return body
  })

  app.post(sourceUploads, async (request, reply) => {
    const { id } = request.params as { id: string }
    const expected = ifMatch(request)
    let parsed: Awaited<ReturnType<typeof readMultipart>>
    try {
      parsed = await readMultipart(request, { maxFiles: 1, maxFileBytes: UPLOAD_FILE_LIMIT })
    } catch (error) {
      mapMultipartError(error)
    }
    const part = parsed.files.get('file')
    if (!part) throw new AppError('REQUEST_INVALID', { reason: 'expected field file' })
    if (part.mimeType !== 'image/png' && part.mimeType !== 'image/jpeg') {
      throw new AppError('REQUEST_INVALID', { reason: 'source artwork must be a PNG or JPEG image' })
    }
    const body = await deps.live2dBoardPrompt.uploadSource(
      id,
      { bytes: part.bytes, mediaType: part.mimeType, originalName: part.filename },
      expected,
      idsOf(request)
    )
    reply.header('etag', etagFor(body.document.rowVersion))
    return body
  })
}
