import type { FastifyInstance } from 'fastify'
import { listPetMemoriesQuerySchema, patchPetMemoryInputSchema } from '@agent2live/contracts'
import { etagFor, ifMatchHeader, parseIfMatch } from '../../../platform/http/conditional'
import { idsOf } from '../../../platform/routes/helpers'
import type { PetMemoryService } from '../memory'

export interface PetMemoryRouteDeps {
  memories: PetMemoryService
}

export function registerPetMemoryRoutes(app: FastifyInstance, deps: PetMemoryRouteDeps): void {
  app.get('/api/v1/pets/:id/memories', async (request) => {
    const petId = (request.params as { id: string }).id
    const filter = listPetMemoriesQuerySchema.parse(request.query)
    return deps.memories.list(petId, filter)
  })

  app.patch('/api/v1/pet-memories/:id', async (request, reply) => {
    const id = (request.params as { id: string }).id
    const input = patchPetMemoryInputSchema.parse(request.body)
    const memory = deps.memories.patch(id, input, parseIfMatch(ifMatchHeader(request)), idsOf(request))
    reply.header('etag', etagFor(memory.rowVersion))
    return memory
  })

  app.delete('/api/v1/pet-memories/:id', async (request, reply) => {
    const id = (request.params as { id: string }).id
    deps.memories.remove(id, parseIfMatch(ifMatchHeader(request)), idsOf(request))
    return reply.status(204).send()
  })
}
