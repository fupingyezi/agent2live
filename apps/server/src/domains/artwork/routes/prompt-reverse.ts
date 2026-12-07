import type { FastifyInstance, FastifyRequest } from 'fastify'
import { applyPromptReverseInputSchema, listPromptReverseResultsQuerySchema } from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'
import { parseIfMatch } from '../../../platform/http/conditional'
import type { PromptReverseService } from '../workflow/prompt-reverse'
import { idsOf } from '../../../platform/routes/helpers'

function ifMatchValue(request: FastifyRequest): string | undefined {
  const raw = request.headers['if-match']
  // Node joins repeated headers with a comma before Fastify exposes them; both shapes mean multiple tags.
  if (Array.isArray(raw) || (typeof raw === 'string' && raw.includes(','))) {
    throw new AppError('REQUEST_INVALID', { reason: 'if_match_multiple' })
  }
  return raw
}

export function registerPromptReverseRoutes(
  app: FastifyInstance,
  services: { promptReverse: PromptReverseService }
): void {
  app.get('/api/v1/art-projects/:id/prompt-reverse-results', async (request) => {
    const projectId = (request.params as { id: string }).id
    const query = listPromptReverseResultsQuerySchema.parse(request.query)
    return services.promptReverse.list(projectId, query)
  })

  app.get('/api/v1/prompt-reverse-results/:resultId', async (request) => {
    return services.promptReverse.get((request.params as { resultId: string }).resultId)
  })

  app.get('/api/v1/prompt-reverse-results/by-agent-run/:agentRunId', async (request) => {
    return services.promptReverse.getByAgentRunId((request.params as { agentRunId: string }).agentRunId)
  })

  app.post('/api/v1/prompt-reverse-results/:resultId/apply', async (request, reply) => {
    const resultId = (request.params as { resultId: string }).resultId
    const expected = parseIfMatch(ifMatchValue(request))
    const input = applyPromptReverseInputSchema.parse(request.body ?? {})
    const result = services.promptReverse.apply(resultId, expected, idsOf(request), input.blockIds)
    reply.header('etag', `"${result.draft.rowVersion}"`)
    return result
  })

  app.post('/api/v1/prompt-reverse-results/:resultId/discard', async (request) => {
    const resultId = (request.params as { resultId: string }).resultId
    return services.promptReverse.discard(resultId, idsOf(request))
  })
}
