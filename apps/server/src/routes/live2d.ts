import type { FastifyInstance, FastifyRequest } from 'fastify'
import {
  createLive2DProjectInputSchema,
  createLive2DProjectVersionInputSchema,
  hashCanonical,
  openLive2DProjectVersionInputSchema,
  patchLive2DDocumentInputSchema,
  setLive2DStageInputSchema,
  type Live2DProjectDto,
  type Live2DProjectVersionDto
} from '@agent2live/contracts'
import { etagFor, parseIfMatch } from '../platform/http/conditional'
import type { Live2DDocumentService } from '../live2d/documents'
import type { Live2DEditRunService } from '../live2d/edit-runs'
import type { Live2DProjectService } from '../live2d/projects'
import type { IdempotencyService } from '../platform/services/idempotency'
import { idsOf, requireIdempotencyKey } from '../platform/routes/helpers'

export interface Live2DRouteDeps {
  live2dProjects: Live2DProjectService
  live2dDocuments: Live2DDocumentService
  live2dEditRuns: Live2DEditRunService
  idempotency: IdempotencyService
}

interface VersionCreationResult {
  version: Live2DProjectVersionDto
  projectRowVersion: number
}

function ifMatch(request: FastifyRequest): number {
  const value = request.headers['if-match']
  return parseIfMatch(Array.isArray(value) ? value[0] : value)
}

export function registerLive2DRoutes(app: FastifyInstance, deps: Live2DRouteDeps): void {
  app.get('/api/v1/art-projects/:id/live2d-projects', async (request) => {
    const { id } = request.params as { id: string }
    return { items: deps.live2dProjects.listProjects(id) }
  })

  app.post('/api/v1/art-projects/:id/live2d-projects', async (request, reply) => {
    const { id } = request.params as { id: string }
    const key = requireIdempotencyKey(request)
    const input = createLive2DProjectInputSchema.parse(request.body ?? {})
    const result = deps.idempotency.run(
      `live2dProject.create:${id}`,
      key,
      hashCanonical({ artProjectId: id, input }),
      () => ({
        status: 201,
        body: deps.live2dProjects.createProject(id, input, idsOf(request))
      })
    )
    const body = result.response.body as Live2DProjectDto
    reply
      .status(result.response.status)
      .header('etag', etagFor(body.rowVersion))
      .header('location', `/api/v1/live2d-projects/${body.id}`)
    return body
  })

  app.get('/api/v1/live2d-projects/:id', async (request, reply) => {
    const { id } = request.params as { id: string }
    const body = deps.live2dProjects.getProject(id)
    reply.header('etag', etagFor(body.rowVersion))
    return body
  })

  app.get('/api/v1/live2d-projects/:id/versions', async (request) => {
    const { id } = request.params as { id: string }
    return { items: deps.live2dProjects.listVersions(id) }
  })

  app.post('/api/v1/live2d-projects/:id/versions', async (request, reply) => {
    const { id } = request.params as { id: string }
    const key = requireIdempotencyKey(request)
    const expected = ifMatch(request)
    const input = createLive2DProjectVersionInputSchema.parse(request.body)
    const result = deps.idempotency.run(
      `live2dVersion.create:${id}`,
      key,
      hashCanonical({ projectId: id, input, expectedRowVersion: expected }),
      () => {
        const version = deps.live2dProjects.createVersion(id, input, expected, idsOf(request))
        // 版本创建同时推进项目指针，后续条件写以项目 revision 为准。
        return {
          status: 201,
          body: { version, projectRowVersion: deps.live2dProjects.getProject(id).rowVersion }
        }
      }
    )
    const created = result.response.body as VersionCreationResult
    // ETag 跟随响应体中的版本 DTO；项目指针推进后的 revision 单独返回，供后续项目 CAS 使用。
    reply
      .status(result.response.status)
      .header('etag', etagFor(created.version.rowVersion))
      .header('x-live2d-project-row-version', String(created.projectRowVersion))
      .header('location', `/api/v1/live2d-project-versions/${created.version.id}`)
    return created.version
  })

  app.patch('/api/v1/live2d-projects/:id/active-version', async (request, reply) => {
    const { id } = request.params as { id: string }
    const expected = ifMatch(request)
    const input = openLive2DProjectVersionInputSchema.parse(request.body)
    const body = deps.live2dProjects.openVersion(id, input.versionId, expected, idsOf(request))
    reply.header('etag', etagFor(body.rowVersion))
    return body
  })

  app.get('/api/v1/live2d-project-versions/:id', async (request, reply) => {
    const { id } = request.params as { id: string }
    const body = deps.live2dProjects.getVersion(id)
    reply.header('etag', etagFor(body.rowVersion))
    return body
  })

  app.get('/api/v1/live2d-project-versions/:id/documents', async (request) => {
    const { id } = request.params as { id: string }
    return { items: deps.live2dProjects.listDocuments(id) }
  })

  app.patch('/api/v1/live2d-project-versions/:id/stage', async (request, reply) => {
    const { id } = request.params as { id: string }
    const expected = ifMatch(request)
    const input = setLive2DStageInputSchema.parse(request.body)
    const body = deps.live2dProjects.setStage(id, input.stage, expected, idsOf(request))
    reply.header('etag', etagFor(body.rowVersion))
    return body
  })

  app.get('/api/v1/live2d-documents/:id', async (request, reply) => {
    const { id } = request.params as { id: string }
    const body = deps.live2dDocuments.get(id)
    reply.header('etag', etagFor(body.rowVersion))
    return body
  })

  app.patch('/api/v1/live2d-documents/:id', async (request, reply) => {
    const { id } = request.params as { id: string }
    const expected = ifMatch(request)
    const input = patchLive2DDocumentInputSchema.parse(request.body)
    const body = deps.live2dDocuments.patch(id, input, expected, idsOf(request))
    reply.header('etag', etagFor(body.rowVersion))
    return body
  })

  app.post('/api/v1/live2d-documents/:id/undo', async (request, reply) => {
    const { id } = request.params as { id: string }
    const expected = ifMatch(request)
    const body = deps.live2dDocuments.undo(id, expected, idsOf(request))
    reply.header('etag', etagFor(body.rowVersion))
    return body
  })

  app.post('/api/v1/live2d-documents/:id/redo', async (request, reply) => {
    const { id } = request.params as { id: string }
    const expected = ifMatch(request)
    const body = deps.live2dDocuments.redo(id, expected, idsOf(request))
    reply.header('etag', etagFor(body.rowVersion))
    return body
  })

  app.get('/api/v1/live2d-documents/:id/operations', async (request) => {
    const { id } = request.params as { id: string }
    return { items: deps.live2dDocuments.listOperations(id) }
  })

  app.post('/api/v1/live2d-documents/:id/edit-runs/:runId/accept', async (request, reply) => {
    const { id, runId } = request.params as { id: string; runId: string }
    const expected = ifMatch(request)
    const body = deps.live2dEditRuns.accept(id, runId, expected, idsOf(request))
    reply.header('etag', etagFor(body.rowVersion))
    return body
  })

  app.post('/api/v1/live2d-documents/:id/edit-runs/:runId/reject', async (request) => {
    const { id, runId } = request.params as { id: string; runId: string }
    return deps.live2dEditRuns.reject(id, runId, idsOf(request))
  })
}
