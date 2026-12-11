import type { FastifyInstance, FastifyRequest } from 'fastify'
import {
  extensionEnableInputSchema,
  type PetExtensionItem,
  type PetExtensionKind
} from '@agent2live/contracts'
import { AppError } from '../../platform/errors'
import type { CustomToolService } from './custom-tools'
import type { McpImportService } from './mcp-imports'
import type { ExtensionManagementService } from './service'

export interface ExtensionRouteDeps {
  extensions: ExtensionManagementService
  customTools?: CustomToolService
  mcpImports?: McpImportService
}

function expectedVersion(request: FastifyRequest): number {
  const value = request.headers['if-match']
  if (value === undefined) return 0
  const text = Array.isArray(value) ? value[0] : value
  const parsed = Number(text?.replaceAll('"', ''))
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new AppError('REQUEST_INVALID', { reason: 'invalid_if_match' })
  }
  return parsed
}

function groupItems(items: readonly PetExtensionItem[]) {
  const initialized = {
    tools: { builtin: [] as PetExtensionItem[], custom: [] as PetExtensionItem[] },
    mcpServers: { builtin: [] as PetExtensionItem[], custom: [] as PetExtensionItem[] },
    skills: { builtin: [] as PetExtensionItem[], custom: [] as PetExtensionItem[] }
  }
  for (const item of items) {
    const group =
      item.extensionKind === 'tool'
        ? initialized.tools
        : item.extensionKind === 'mcp'
          ? initialized.mcpServers
          : initialized.skills
    group[item.source].push(item)
  }
  return {
    schemaVersion: 'extensions/1',
    ...initialized,
    counts: {
      builtin: items.filter((item) => item.source === 'builtin').length,
      custom: items.filter((item) => item.source === 'custom').length
    }
  }
}

export function registerExtensionRoutes(app: FastifyInstance, deps: ExtensionRouteDeps): void {
  app.get('/api/v1/extensions/pet-resources', async () => groupItems(await deps.extensions.list()))

  const patch = (path: string, kind: PetExtensionKind): void => {
    app.patch(path, async (request) => {
      const { id } = request.params as { id: string }
      const input = extensionEnableInputSchema.parse(request.body)
      const item = await deps.extensions.update(kind, id, input, expectedVersion(request))
      return item
    })
  }
  patch('/api/v1/extensions/tools/:id', 'tool')
  patch('/api/v1/extensions/mcp-servers/:id', 'mcp')
  patch('/api/v1/extensions/skills/:id', 'skill')

  if (deps.customTools) {
    app.get('/api/v1/extensions/tools', async () => ({ items: deps.customTools!.list() }))
    app.post('/api/v1/extensions/tool-imports/preview', async (request) =>
      deps.customTools!.preview(request.body)
    )
    app.post('/api/v1/extensions/tool-imports/commit', async (request) => ({
      items: await deps.customTools!.commit(request.body)
    }))
    app.delete('/api/v1/extensions/tools/:id', async (request, reply) => {
      const { id } = request.params as { id: string }
      await deps.customTools!.delete(id)
      return reply.status(204).send()
    })
  }
  if (deps.mcpImports) {
    app.post('/api/v1/extensions/mcp-server-imports/preview', async (request) =>
      deps.mcpImports!.preview(request.body)
    )
    app.post('/api/v1/extensions/mcp-server-imports/commit', async (request) => ({
      items: await deps.mcpImports!.commit(request.body)
    }))
  }
}
