import type { FastifyInstance, FastifyRequest } from 'fastify'
import { updateExternalAgentInputSchema } from '@agent2live/contracts'
import { AppError } from '../../platform/errors'
import type { ExternalAgentService } from './external-agents'

export interface AgentManagementRouteDeps {
  externalAgents: ExternalAgentService
}

function ifMatch(request: FastifyRequest): number {
  const value = request.headers['if-match']
  if (value === undefined) throw new AppError('REQUEST_INVALID', { reason: 'if-match required' })
  const text = Array.isArray(value) ? value[0] : value
  const parsed = Number(text?.replaceAll('"', ''))
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new AppError('REQUEST_INVALID', { reason: 'invalid_if_match' })
  }
  return parsed
}

export function registerAgentManagementRoutes(
  app: FastifyInstance,
  deps: AgentManagementRouteDeps
): void {
  app.get('/api/v1/agents', async () => ({ items: await deps.externalAgents.listAgents() }))
  app.get('/api/v1/external-agents', async () => ({ items: await deps.externalAgents.list() }))
  app.get('/api/v1/external-agents/:id', async (request) => {
    const { id } = request.params as { id: string }
    return deps.externalAgents.get(id)
  })
  app.patch('/api/v1/external-agents/:id', async (request) => {
    const { id } = request.params as { id: string }
    const input = updateExternalAgentInputSchema.parse(request.body)
    return deps.externalAgents.update(id, input, ifMatch(request))
  })
  app.post('/api/v1/external-agents/:id/detect', async (request) => {
    const { id } = request.params as { id: string }
    return deps.externalAgents.detect(id)
  })
  app.post('/api/v1/external-agents/:id/test', async (request) => {
    const { id } = request.params as { id: string }
    return deps.externalAgents.test(id)
  })
}
