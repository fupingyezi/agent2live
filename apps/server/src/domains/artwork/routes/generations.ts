import type { FastifyInstance } from 'fastify'
import { createGenerationInputSchema, generationListQuerySchema, hashCanonical } from '@agent2live/contracts'
import { AgentRuntimeError, type AgentHarness } from '@agent2live/agent-runtime'
import { ARTWORK_IMAGE_GENERATE_ID } from '../agent/agent-definitions'
import type { ArtworkAgentService } from '../agent/agent-service'
import { AppError } from '../../../platform/errors'
import type { GenerationService } from '../services/generations'
import type { IdempotencyService } from '../../../platform/services/idempotency'
import { idsOf, requireIdempotencyKey } from '../../../platform/routes/helpers'

export function registerGenerationRoutes(
  app: FastifyInstance,
  deps: {
    generations: GenerationService
    idempotency: IdempotencyService
    agent: Pick<AgentHarness, 'createRun'>
    artworkAgent: Pick<ArtworkAgentService, 'watch'>
  }
): void {
  app.post('/api/v1/art-projects/:id/generations', async (request, reply) => {
    const projectId = (request.params as { id: string }).id
    const key = requireIdempotencyKey(request)
    const input = createGenerationInputSchema.parse(request.body ?? {})
    let run
    try {
      run = await deps.agent.createRun({
        definitionId: ARTWORK_IMAGE_GENERATE_ID,
        definitionVersion: '1.0.0',
        scope: { kind: 'artProject', id: projectId },
        context: { operation: 'art.generate', input },
        provider: null,
        idempotencyKey: `image.generate:${projectId}:${key}`
      })
    } catch (error) {
      if (error instanceof AgentRuntimeError && error.code === 'IDEMPOTENCY_KEY_REUSED') {
        throw new AppError('IDEMPOTENCY_KEY_REUSED', { scope: `generation.create:${projectId}` })
      }
      throw error
    }
    deps.artworkAgent.watch(run.id)
    reply.status(202)
    reply.header('location', `/api/v1/agent-runs/${run.id}`)
    return { runId: run.id }
  })

  app.get('/api/v1/generations/:generationId', async (request) =>
    deps.generations.get((request.params as { generationId: string }).generationId)
  )

  app.get('/api/v1/generations/by-agent-run/:agentRunId', async (request) =>
    deps.generations.getByAgentRunId((request.params as { agentRunId: string }).agentRunId)
  )

  app.get('/api/v1/art-projects/:id/generations', async (request) => {
    const projectId = (request.params as { id: string }).id
    const query = generationListQuerySchema.parse(request.query)
    return deps.generations.list(projectId, query.limit)
  })

  app.post('/api/v1/generations/:generationId/discard', async (request) => {
    const generationId = (request.params as { generationId: string }).generationId
    const key = requireIdempotencyKey(request)
    const result = deps.idempotency.run(
      `generation.discard:${generationId}`,
      key,
      hashCanonical({ generationId }),
      () => ({ status: 200, body: deps.generations.discard(generationId, idsOf(request)) })
    )
    return result.response.body
  })
}
