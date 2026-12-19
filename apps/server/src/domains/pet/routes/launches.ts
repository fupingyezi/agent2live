import type { FastifyInstance } from 'fastify'
import { commitPetLaunchInputSchema, failPetLaunchInputSchema } from '@agent2live/contracts'
import { etagFor, parseIfMatch } from '../../../platform/http/conditional'
import { idsOf } from '../../../platform/routes/helpers'
import type { PetLaunchService } from '../launches'

export interface PetLaunchRouteDeps {
  launches: PetLaunchService
}

export function registerPetLaunchRoutes(app: FastifyInstance, deps: PetLaunchRouteDeps): void {
  app.post('/api/v1/pets/:id/launches', async (request, reply) => {
    const petId = (request.params as { id: string }).id
    const result = deps.launches.start(petId, idsOf(request))
    reply.status(201)
    return result
  })

  app.post('/api/v1/pets/:id/update', async (request) => {
    const petId = (request.params as { id: string }).id
    return deps.launches.startUpdate(petId, idsOf(request))
  })

  app.post('/api/v1/pets/:id/deactivate', async (request, reply) => {
    const petId = (request.params as { id: string }).id
    const pet = deps.launches.deactivate(petId, parseIfMatch(request.headers['if-match']), idsOf(request))
    reply.header('etag', etagFor(pet.rowVersion))
    return pet
  })

  app.get('/api/v1/pets/active/runtime', async () => deps.launches.activeRuntime())

  app.get('/api/v1/pets/:id/runtime', async (request) => {
    return deps.launches.petRuntime((request.params as { id: string }).id)
  })

  app.get('/api/v1/pet-launches/:id', async (request) => {
    return deps.launches.get((request.params as { id: string }).id)
  })

  app.post('/api/v1/pet-launches/:id/commit', async (request, reply) => {
    const launchId = (request.params as { id: string }).id
    const proof = commitPetLaunchInputSchema.parse(request.body)
    const pet = deps.launches.commit(launchId, proof, idsOf(request))
    reply.header('etag', etagFor(pet.rowVersion))
    return pet
  })

  app.post('/api/v1/pet-launches/:id/fail', async (request) => {
    const launchId = (request.params as { id: string }).id
    const input = failPetLaunchInputSchema.parse(request.body)
    return deps.launches.fail(launchId, input.errorCode, idsOf(request))
  })
}
