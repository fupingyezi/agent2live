import type { FastifyInstance, FastifyRequest } from 'fastify'
import { updatePermissionPolicyInputSchema } from '@agent2live/contracts'
import { AppError } from '../../platform/errors'
import type { PermissionPolicyService } from './permissions'

export interface AboutService {
  get(): Promise<{
    appName: string
    appVersion: string
    runtime: { node: string; electron: string | null }
    dataDirectory: string
    licenses: { name: string; url: string }[]
  }>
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

export function registerSystemManagementRoutes(
  app: FastifyInstance,
  deps: { permissions: PermissionPolicyService; about: AboutService }
): void {
  app.get('/api/v1/system/permission-policies', async () => ({
    items: await deps.permissions.list()
  }))
  app.patch('/api/v1/system/permission-policies', async (request) => {
    const input = updatePermissionPolicyInputSchema.parse(request.body)
    return deps.permissions.update(input, ifMatch(request))
  })
  app.get('/api/v1/system/about', async () => deps.about.get())
}
