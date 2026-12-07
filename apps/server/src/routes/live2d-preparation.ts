import type { FastifyInstance, FastifyRequest } from 'fastify'
import {
  decisionLive2DAuditInputSchema,
  generateReadyArtInputSchema,
  live2dBoardGenerateInputSchema,
  live2dBoardPromptInputSchema,
  live2dBoardPromptReplaceInputSchema,
  markLive2DPreparationReadyInputSchema,
  planPreparationInputSchema,
  startLive2DAuditInputSchema
} from '@agent2live/contracts'
import { AppError } from '../platform/errors'
import { etagFor, parseIfMatch } from '../platform/http/conditional'
import type { Live2DDocumentService } from '../live2d/documents'
import type { Live2DEditRunService } from '../live2d/edit-runs'
import type { Live2DPreparationService } from '../live2d/preparation/audit-service'
import type { BoardGenerationService } from '../live2d/preparation/board-generation'
import type { BoardPromptService } from '../live2d/preparation/board-prompt'
import type { PreparationPlannerService } from '../live2d/preparation/planner'
import type { ReadyArtService } from '../live2d/preparation/ready-art'
import { idsOf, requireIdempotencyKey } from '../platform/routes/helpers'
import { mapMultipartError, readMultipart, UPLOAD_FILE_LIMIT } from '../platform/routes/multipart'

export interface Live2DPreparationRouteDeps {
  live2dPreparation: Live2DPreparationService
  live2dPreparationPlanner: PreparationPlannerService
  live2dReadyArt: ReadyArtService
  live2dBoardPrompt: BoardPromptService
  live2dBoardGeneration: BoardGenerationService
  live2dDocuments: Live2DDocumentService
  live2dEditRuns: Live2DEditRunService
}

function ifMatch(request: FastifyRequest): number {
  const value = request.headers['if-match']
  return parseIfMatch(Array.isArray(value) ? value[0] : value)
}

function requirePreparationDocument(documents: Live2DDocumentService, documentId: string) {
  const document = documents.get(documentId)
  if (document.kind !== 'preparation') {
    throw new AppError('REQUEST_INVALID', { reason: 'route requires a preparation document' })
  }
  return document
}

/**
 * 审计、规划与生成的路由只做校验和转发：耗时发生在共享运行里，请求内不等 Provider。
 * 同一幂等键的重复创建由运行存储收敛，响应始终返回同一组运行标识。
 */
export function registerLive2DPreparationRoutes(
  app: FastifyInstance,
  deps: Live2DPreparationRouteDeps
): void {
  const audits = '/api/v1/live2d-project-versions/:id/preparation/audits'
  const ready = '/api/v1/live2d-project-versions/:id/preparation/ready'
  const planRuns = '/api/v1/live2d-documents/:id/preparation-plan-runs'
  const readyArtRuns = '/api/v1/live2d-documents/:id/ready-art-runs'
  const readyArtUploads = '/api/v1/live2d-documents/:id/ready-art-uploads'
  const editRuns = '/api/v1/live2d-documents/:id/edit-runs'
  const promptProposals = '/api/v1/live2d-documents/:id/preparation/prompt-proposals'
  const boardPrompt = '/api/v1/live2d-documents/:id/preparation/board-prompt'
  const boardGenerations = '/api/v1/live2d-documents/:id/preparation/board-generations'
  const sourceUploads = '/api/v1/live2d-documents/:id/preparation/source-uploads'

  app.post(audits, async (request, reply) => {
    const { id } = request.params as { id: string }
    const key = requireIdempotencyKey(request)
    const input = startLive2DAuditInputSchema.parse(request.body)
    const started = await deps.live2dPreparation.startAudit(id, input, key, idsOf(request))
    reply.status(202).header('location', `${audits.replace(':id', id)}/${started.auditId}`)
    return started
  })

  app.get(audits, async (request) => {
    const { id } = request.params as { id: string }
    return { items: deps.live2dPreparation.listAudits(id) }
  })

  app.get(`${audits}/:auditId`, async (request) => {
    const { id, auditId } = request.params as { id: string; auditId: string }
    return deps.live2dPreparation.getAudit(id, auditId)
  })

  app.post(`${audits}/:auditId/decisions`, async (request) => {
    const { id, auditId } = request.params as { id: string; auditId: string }
    const input = decisionLive2DAuditInputSchema.parse(request.body)
    return deps.live2dPreparation.decide(id, auditId, input, idsOf(request))
  })

  app.post(ready, async (request, reply) => {
    const { id } = request.params as { id: string }
    const expected = ifMatch(request)
    const input = markLive2DPreparationReadyInputSchema.parse(request.body)
    const body = deps.live2dPreparation.markReady(id, expected, input.auditId, idsOf(request))
    reply.header('etag', etagFor(body.rowVersion))
    return body
  })

  app.post(planRuns, async (request, reply) => {
    const { id } = request.params as { id: string }
    const key = requireIdempotencyKey(request)
    const input = planPreparationInputSchema.parse(request.body)
    const document = requirePreparationDocument(deps.live2dDocuments, id)
    const body = await deps.live2dPreparationPlanner.plan(
      document.live2dProjectVersionId,
      input,
      key,
      idsOf(request)
    )
    reply.status(202)
    return body
  })

  app.post(readyArtRuns, async (request, reply) => {
    const { id } = request.params as { id: string }
    const key = requireIdempotencyKey(request)
    const input = generateReadyArtInputSchema.parse(request.body)
    const document = requirePreparationDocument(deps.live2dDocuments, id)
    const items = []
    for (let candidateIndex = 0; candidateIndex < input.count; candidateIndex += 1) {
      const started = await deps.live2dReadyArt.generateCandidate(
        document.live2dProjectVersionId,
        { planHash: input.planHash, candidateIndex },
        `${key}:${candidateIndex}`,
        idsOf(request)
      )
      items.push({ candidateIndex, ...started })
    }
    reply.status(202)
    return { items }
  })

  app.post(readyArtUploads, async (request, reply) => {
    const { id } = request.params as { id: string }
    const expected = ifMatch(request)
    const key = requireIdempotencyKey(request)
    let parsed: Awaited<ReturnType<typeof readMultipart>>
    try {
      parsed = await readMultipart(request, { maxFiles: 1, maxFileBytes: UPLOAD_FILE_LIMIT })
    } catch (error) {
      mapMultipartError(error)
    }
    const part = parsed.files.get('file')
    if (!part) throw new AppError('REQUEST_INVALID', { reason: 'expected field file' })
    if (part.mimeType !== 'image/png' && part.mimeType !== 'image/jpeg') {
      throw new AppError('REQUEST_INVALID', { reason: 'ready art must be a PNG or JPEG image' })
    }
    const body = await deps.live2dReadyArt.uploadReadyArt(
      id,
      { bytes: part.bytes, mediaType: part.mimeType, originalName: part.filename },
      expected,
      key,
      idsOf(request)
    )
    reply.status(202).header('location', `/api/v1/assets/${body.assetId}`)
    return body
  })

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
