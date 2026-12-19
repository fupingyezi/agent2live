import type { FastifyInstance } from 'fastify'
import { createPetInputSchema, hashCanonical, updatePetInputSchema } from '@agent2live/contracts'
import { etagFor, parseIfMatch } from '../../../platform/http/conditional'
import type { IdempotencyService } from '../../../platform/services/idempotency'
import { idsOf, requireIdempotencyKey } from '../../../platform/routes/helpers'
import type { PetService } from '../pets'

export interface PetRouteDeps {
  pets: PetService
  idempotency: IdempotencyService
}

export function registerPetRoutes(app: FastifyInstance, deps: PetRouteDeps): void {
  app.get('/api/v1/pets', async () => deps.pets.list())

  app.get('/api/v1/pet-models/eligible', async () => deps.pets.listEligibleModels())

  app.post('/api/v1/pets', async (request, reply) => {
    const input = createPetInputSchema.parse(request.body)
    const key = requireIdempotencyKey(request)
    const ids = idsOf(request)
    const result = deps.idempotency.run('pet.create', key, hashCanonical(input), () => {
      const pet =
        input.source === 'live2d'
          ? deps.pets.createFromModel(
              { characterId: input.characterId, modelId: input.modelId, name: input.name },
              ids
            )
          : deps.pets.createFromImport(
              { importId: input.importId, characterId: input.characterId, name: input.name },
              ids
            )
      return { status: 201, body: pet }
    })
    const pet = result.response.body as ReturnType<PetService['get']>
    reply.status(201).header('etag', etagFor(pet.rowVersion)).header('location', `/api/v1/pets/${pet.id}`)
    return pet
  })

  app.get('/api/v1/pets/:id', async (request, reply) => {
    const pet = deps.pets.get((request.params as { id: string }).id)
    reply.header('etag', etagFor(pet.rowVersion))
    return pet
  })

  app.patch('/api/v1/pets/:id', async (request, reply) => {
    const id = (request.params as { id: string }).id
    const input = updatePetInputSchema.parse(request.body)
    const pet = deps.pets.update(id, input, parseIfMatch(request.headers['if-match']), idsOf(request))
    reply.header('etag', etagFor(pet.rowVersion))
    return pet
  })

  app.delete('/api/v1/pets/:id', async (request, reply) => {
    const id = (request.params as { id: string }).id
    deps.pets.softDelete(id, parseIfMatch(request.headers['if-match']), idsOf(request))
    return reply.status(204).send()
  })
}
