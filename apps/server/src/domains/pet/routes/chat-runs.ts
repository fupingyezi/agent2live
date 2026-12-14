import type { FastifyInstance } from 'fastify'
import { startPetChatInputSchema } from '@agent2live/contracts'
import { idsOf, requireIdempotencyKey } from '../../../platform/routes/helpers'
import type { PetChatService } from '../chat'

export interface PetChatRouteDeps {
  chat: PetChatService
}

export function registerPetChatRoutes(app: FastifyInstance, deps: PetChatRouteDeps): void {
  app.post('/api/v1/pets/:id/chat-runs', async (request, reply) => {
    const petId = (request.params as { id: string }).id
    const input = startPetChatInputSchema.parse(request.body)
    requireIdempotencyKey(request)
    const result = await deps.chat.start(petId, input, idsOf(request))
    return reply.status(202).send(result)
  })
}
