import type { FastifyInstance } from 'fastify'
import {
  externalTaskSourceSchema,
  hookSignalSchema,
  patchExternalTaskSourceInputSchema,
  patchPetMonitorSettingsInputSchema
} from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'
import { etagFor, ifMatchHeader, parseIfMatch } from '../../../platform/http/conditional'
import { idsOf, requireIdempotencyKey } from '../../../platform/routes/helpers'
import type { ExternalTaskService } from '../tasks'

export interface PetTaskRouteDeps {
  tasks: ExternalTaskService
}

export function registerPetTaskRoutes(app: FastifyInstance, deps: PetTaskRouteDeps): void {
  app.post('/api/v1/external-task-events', async (request, reply) => {
    const idempotencyKey = requireIdempotencyKey(request)
    const signal = hookSignalSchema.parse(request.body)
    if (idempotencyKey !== signal.deliveryId) {
      throw new AppError('REQUEST_INVALID', { reason: 'delivery_id_mismatch' })
    }
    const result = deps.tasks.ingestSignal(signal, request.reporterBinding, idsOf(request))
    return reply.status(result.accepted ? 202 : 200).send(result)
  })

  app.get('/api/v1/external-task-sources', async () => {
    return deps.tasks.listSources()
  })

  app.patch('/api/v1/external-task-sources/:source', async (request, reply) => {
    const source = externalTaskSourceSchema.parse((request.params as { source: string }).source)
    const input = patchExternalTaskSourceInputSchema.parse(request.body)
    const result = deps.tasks.patchSource(source, input, parseIfMatch(ifMatchHeader(request)), idsOf(request))
    reply.header('etag', etagFor(result.rowVersion))
    return result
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
