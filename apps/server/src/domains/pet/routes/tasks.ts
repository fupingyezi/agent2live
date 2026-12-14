import type { FastifyInstance } from 'fastify'
import { normalizedExternalTaskEventSchema, patchPetMonitorSettingsInputSchema } from '@agent2live/contracts'
import { etagFor, ifMatchHeader, parseIfMatch } from '../../../platform/http/conditional'
import { idsOf, requireIdempotencyKey } from '../../../platform/routes/helpers'
import type { ExternalTaskService } from '../tasks'

export interface PetTaskRouteDeps {
  tasks: ExternalTaskService
}

export function registerPetTaskRoutes(app: FastifyInstance, deps: PetTaskRouteDeps): void {
  app.post('/api/v1/external-task-events', async (request, reply) => {
    const event = normalizedExternalTaskEventSchema.parse(request.body)
    requireIdempotencyKey(request)
    const result = deps.tasks.ingest(event, idsOf(request))
    return reply.status(result.deduplicated ? 200 : 202).send(result)
  })

  app.get('/api/v1/pets/:id/tasks', async (request) => {
    return deps.tasks.list((request.params as { id: string }).id)
  })

  app.get('/api/v1/pets/:id/monitor-settings', async (request, reply) => {
    const settings = deps.tasks.monitorSettings((request.params as { id: string }).id)
    reply.header('etag', etagFor(settings.rowVersion))
    return settings
  })

  app.patch('/api/v1/pets/:id/monitor-settings', async (request, reply) => {
    const id = (request.params as { id: string }).id
    const input = patchPetMonitorSettingsInputSchema.parse(request.body)
    const settings = deps.tasks.patchMonitorSettings(
      id,
      input,
      parseIfMatch(ifMatchHeader(request)),
      idsOf(request)
    )
    reply.header('etag', etagFor(settings.rowVersion))
    return settings
  })
}
