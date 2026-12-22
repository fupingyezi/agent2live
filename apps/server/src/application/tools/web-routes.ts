import type { FastifyInstance } from 'fastify'
import { webConfigurationSchema } from '@agent2live/contracts'
import type { WebResearch } from './web'

export function registerWebRoutes(app: FastifyInstance, web: WebResearch): void {
  app.get('/api/v1/extensions/web-research', async () => web.settings())
  app.patch('/api/v1/extensions/web-research', async (request) =>
    web.configure(webConfigurationSchema.parse(request.body))
  )
  app.get<{ Params: { runId: string } }>('/api/v1/agent-runs/:runId/web-sources', async (request) => ({
    sources: web.sources(request.params.runId)
  }))
}
