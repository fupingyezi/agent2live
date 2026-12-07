import type { FastifyInstance } from 'fastify'
import { acceptSuggestionInputSchema, emptyBodySchema } from '@agent2live/contracts'
import type { PromptSuggestionService } from '../services/prompt-suggestions'
import { idsOf } from '../../../platform/routes/helpers'

export function registerPromptSuggestionRoutes(
  app: FastifyInstance,
  services: { promptSuggestions: PromptSuggestionService }
): void {
  app.get('/api/v1/prompt-suggestions/:suggestionId', async (request) => {
    return services.promptSuggestions.get((request.params as { suggestionId: string }).suggestionId)
  })

  app.get('/api/v1/prompt-suggestions/by-agent-run/:agentRunId', async (request) => {
    return services.promptSuggestions.getByAgentRunId((request.params as { agentRunId: string }).agentRunId)
  })

  app.post('/api/v1/prompt-suggestions/:suggestionId/accept', async (request) => {
    const suggestionId = (request.params as { suggestionId: string }).suggestionId
    const input = acceptSuggestionInputSchema.parse(request.body ?? {})
    return services.promptSuggestions.accept(
      suggestionId,
      input.expectedDraftRowVersion,
      idsOf(request),
      input.operationIndexes
    )
  })

  app.post('/api/v1/prompt-suggestions/:suggestionId/reject', async (request) => {
    const suggestionId = (request.params as { suggestionId: string }).suggestionId
    emptyBodySchema.parse(request.body ?? {})
    return services.promptSuggestions.reject(suggestionId, idsOf(request))
  })
}
