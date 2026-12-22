import type { FastifyInstance, FastifyRequest } from 'fastify'
import {
  userTaskClaimSchema,
  userTaskCreateSchema,
  userTaskParamsSchema,
  userTaskPatchSchema,
  userTaskScopeSchema,
  userTaskTimeSchema
} from '@agent2live/contracts'
import { parseIfMatch, ifMatchHeader } from '../../platform/http/conditional'
import { requireIdempotencyKey } from '../../platform/routes/helpers'
import type { UserTaskService } from './user-tasks'

function target(request: FastifyRequest) {
  const { kind, id, taskId } = userTaskParamsSchema.parse(request.params)
  return {
    scope: { kind, id },
    ref: { taskId, version: parseIfMatch(ifMatchHeader(request)) },
    key: requireIdempotencyKey(request)
  }
}

export function registerUserTaskRoutes(app: FastifyInstance, tasks: UserTaskService): void {
  const path = '/api/v1/user-tasks/:kind/:id'
  app.get(path, async (request) => ({ items: tasks.list(userTaskScopeSchema.parse(request.params)) }))
  app.post(path, async (request) =>
    tasks.create(
      userTaskScopeSchema.parse(request.params),
      userTaskCreateSchema.parse(request.body),
      requireIdempotencyKey(request)
    )
  )
  app.patch(path + '/:taskId', async (request) => {
    const { scope, ref, key } = target(request)
    return tasks.update(scope, { ...ref, ...userTaskPatchSchema.parse(request.body) }, key)
  })
  app.put(path + '/:taskId/reminder', async (request) => {
    const { scope, ref, key } = target(request)
    return tasks.schedule(scope, { ...ref, ...userTaskTimeSchema.parse(request.body) }, key)
  })
  app.delete(path + '/:taskId/reminder', async (request) => {
    const { scope, ref, key } = target(request)
    return tasks.cancel(scope, { ...ref, target: 'reminder' }, key)
  })
  app.delete(path + '/:taskId', async (request) => {
    const { scope, ref, key } = target(request)
    return tasks.cancel(scope, { ...ref, target: 'task' }, key)
  })
  app.post('/api/v1/user-reminders/claim', async (request) => ({
    items: tasks.claim(userTaskClaimSchema.parse(request.body).petId)
  }))
}
