import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { createGenerationInputSchema } from '@agent2live/contracts'
import { assertManifestCoverage, collectRegisteredRoutes } from '../../../openapi/coverage'
import { buildOpenApiDocument, OPENAPI_TITLE } from '../../../openapi/generate'
import { manifest } from '../../../openapi/manifest'
import { OPENAPI_OUTPUT, renderOpenApi } from '../../../openapi/pipeline'
import {
  buildResponseSchemas,
  responseTypeNames,
  zodSchemaToJsonSchema
} from '../../../openapi/schema-registry'
import { validateManifest, validateOpenApi } from '../../../openapi/validate'

describe('openapi route coverage', () => {
  it('collects every registered route exactly once without HEAD twins', async () => {
    const routes = await collectRegisteredRoutes()
    const keys = routes.map((route) => `${route.method} ${route.path}`).sort()

    expect(keys).toHaveLength(manifest.length)
    expect(keys).toContain('GET /health')
    expect(keys).toContain('GET /api/v1/events')
    expect(keys).toContain('GET /api/v1/agent-runtime/capabilities')
    expect(routes.some((route) => route.method === 'HEAD')).toBe(false)
  })
})

function assertEnumValuesDescribed(node: unknown, schemas: Record<string, any>, path: string): void {
  if (Array.isArray(node)) {
    node.forEach((child, index) => assertEnumValuesDescribed(child, schemas, `${path}[${index}]`))
    return
  }
  if (node === null || typeof node !== 'object') return
  const record = node as Record<string, any>
  let values: unknown[] | null = null
  if (Array.isArray(record.enum)) {
    values = record.enum
  } else if (typeof record.$ref === 'string') {
    const target = schemas[record.$ref.split('/').pop() ?? '']
    if (target && Array.isArray(target.enum)) values = target.enum
  }
  if (values) {
    expect(typeof record.description, `enum at ${path} must have a description`).toBe('string')
    for (const value of values) {
      expect(record.description, `enum at ${path} must explain ${String(value)}`).toContain(
        `\`${String(value)}\``
      )
    }
  }
  for (const [key, child] of Object.entries(record)) {
    if (key === 'example' || key === 'enum' || key === '$ref') continue
    assertEnumValuesDescribed(child, schemas, `${path}.${key}`)
  }
}

describe('openapi schema registry', () => {
  it('converts request Zod schemas to OpenAPI-compatible JSON Schema', () => {
    const schema = zodSchemaToJsonSchema(createGenerationInputSchema)
    expect(schema).toMatchObject({ type: 'object' })
    expect(schema).not.toHaveProperty('$schema')
    expect(schema.properties).toHaveProperty('promptVersionId')
  })

  it('generates every declared response type and patches Zod-inferred fields', () => {
    const schemas = buildResponseSchemas() as Record<string, any>
    for (const name of responseTypeNames) expect(schemas[name]).toBeDefined()
    expect(schemas.PromptDraftDto.properties.state).toMatchObject({
      $ref: expect.stringMatching(/PromptSpecV2$/)
    })
    expect(schemas.PromptSpecV2.properties.blocks).toBeDefined()
    expect(schemas.ProviderConnectionDto.properties.models.items).toMatchObject({
      $ref: expect.stringMatching(/ProviderModelProfile$/)
    })
    expect(schemas.ProviderConnectionDto.properties.defaultModelId).toBeDefined()
    expect(schemas.ProviderConnectionDto.properties.presetId).toBeDefined()
    expect(schemas.ProviderConnectionDto.properties).not.toHaveProperty('model')
    expect(schemas.ProviderConnectionDto.properties).not.toHaveProperty('capabilities')
    expect(schemas.ProblemDetails).toBeDefined()
  })

  it('publishes Chinese names, descriptions and examples for every model', () => {
    const schemas = buildResponseSchemas() as Record<string, any>
    expect(schemas.ResponseTypeName).toBeUndefined()
    const names = Object.keys(schemas)
    expect(names.length).toBeGreaterThan(responseTypeNames.length - 1)
    for (const name of names) {
      expect(schemas[name].title, `${name} title`).toBeTruthy()
      expect(schemas[name].description, `${name} description`).toBeTruthy()
      expect(schemas[name].example, `${name} example`).toBeDefined()
    }
    expect(schemas.JobStatus.description).toContain('`unknown_outcome`')
    expect(schemas.JobDto.properties.status.description).toContain('`queued`')
  })

  it('explains every enum value in field descriptions', () => {
    const schemas = buildResponseSchemas() as Record<string, any>
    for (const [name, schema] of Object.entries(schemas)) {
      assertEnumValuesDescribed(schema, schemas, name)
    }
  })
})

describe('openapi wire timestamps', () => {
  it('converts JSON timestamp fields to date-time but leaves SSE and numbers alone', () => {
    const schemas = buildResponseSchemas() as Record<string, any>
    expect(schemas.ArtProjectDto.properties.createdAt).toMatchObject({
      type: 'string',
      format: 'date-time'
    })
    expect(schemas.ArtProjectDto.properties.deletedAt).toMatchObject({
      type: 'string',
      format: 'date-time',
      nullable: true
    })
    expect(schemas.ArtProjectDto.properties.rowVersion).toMatchObject({ type: 'number' })
    expect(schemas.ProviderProbeDto.properties.checkedAt).toMatchObject({ type: 'number' })
    expect(schemas.SseEvent.properties.createdAt).toMatchObject({ type: 'number' })
    expect(JSON.stringify(schemas)).not.toContain('#/definitions/')
  })
})

const assistantToolRoutes = [
  'GET /api/v1/file-grants',
  'DELETE /api/v1/file-grants/:rootId',
  'GET /api/v1/agent-tool-settings',
  'PATCH /api/v1/agent-tool-settings',
  'GET /api/v1/agent-tool-reviews',
  'GET /api/v1/extensions/web-research',
  'PATCH /api/v1/extensions/web-research',
  'GET /api/v1/agent-runs/:runId/web-sources',
  'GET /api/v1/user-tasks/:kind/:id',
  'POST /api/v1/user-tasks/:kind/:id',
  'PATCH /api/v1/user-tasks/:kind/:id/:taskId',
  'DELETE /api/v1/user-tasks/:kind/:id/:taskId',
  'PUT /api/v1/user-tasks/:kind/:id/:taskId/reminder',
  'DELETE /api/v1/user-tasks/:kind/:id/:taskId/reminder',
  'POST /api/v1/user-reminders/claim'
]

describe('openapi manifest groups', () => {
  it('covers system, character, project, and fork routes', () => {
    const group = manifest.filter((operation) =>
      ['system', 'characters', 'projects'].includes(operation.group)
    )
    expect(group).toHaveLength(18)
    expect(group.map((operation) => `${operation.method} ${operation.path}`)).toEqual(
      expect.arrayContaining([
        'GET /health',
        'GET /api/v1/events',
        'GET /api/v1/characters',
        'POST /api/v1/characters',
        'GET /api/v1/art-projects/:id',
        'GET /api/v1/art-projects/tree',
        'POST /api/v1/prompt-versions/:versionId/forks',
        'PATCH /api/v1/art-projects/:id/fork-link'
      ])
    )
  })

  it('covers all prompt routes', () => {
    const group = manifest.filter((operation) => operation.group === 'prompt')
    expect(group).toHaveLength(17)
    expect(group.map((operation) => `${operation.method} ${operation.path}`)).toEqual(
      expect.arrayContaining([
        'POST /api/v1/art-projects/:id/prompt-inputs',
        'POST /api/v1/art-projects/:id/prompt-drafts/:draftId/commit',
        'GET /api/v1/prompt-sync-results/by-agent-run/:agentRunId',
        'GET /api/v1/prompt-reverse-results/by-agent-run/:agentRunId',
        'GET /api/v1/prompt-suggestions/by-agent-run/:agentRunId',
        'POST /api/v1/prompt-suggestions/:suggestionId/reject'
      ])
    )
    expect(group.map((operation) => `${operation.method} ${operation.path}`)).not.toEqual(
      expect.arrayContaining([
        'POST /api/v1/art-projects/:id/prompt-reverse',
        'POST /api/v1/prompt-versions/:versionId/suggestions'
      ])
    )
  })

  it('covers generations, art versions, and jobs', () => {
    const group = manifest.filter((operation) => operation.group === 'generations')
    expect(group).toHaveLength(13)
    expect(group.map((operation) => `${operation.method} ${operation.path}`)).toEqual(
      expect.arrayContaining([
        'POST /api/v1/art-projects/:id/generations',
        'GET /api/v1/generations/:generationId',
        'GET /api/v1/generations/by-agent-run/:agentRunId',
        'POST /api/v1/generation-candidates/:candidateId/accept',
        'GET /api/v1/jobs/:id/events',
        'POST /api/v1/jobs/:id/cancel'
      ])
    )
  })

  it('covers providers, assets, and backups', () => {
    const group = manifest.filter((operation) => operation.group === 'resources')
    expect(group).toHaveLength(14)
    expect(group.map((operation) => `${operation.method} ${operation.path}`)).toEqual(
      expect.arrayContaining([
        'POST /api/v1/assets',
        'GET /api/v1/assets/:id/content',
        'POST /api/v1/providers/:id/test',
        'GET /api/v1/backups/:backupId/download'
      ])
    )
  })

  it('covers Live2D projects, versions, editable documents and candidate decisions', () => {
    const group = manifest.filter((operation) => operation.group === 'live2d')
    expect(group).toHaveLength(43)
    expect(group.map((operation) => `${operation.method} ${operation.path}`)).toEqual(
      expect.arrayContaining([
        'POST /api/v1/art-projects/:id/live2d-projects',
        'GET /api/v1/art-projects/:id/live2d-projects',
        'GET /api/v1/live2d-projects/:id',
        'GET /api/v1/live2d-projects/:id/versions',
        'POST /api/v1/live2d-projects/:id/versions',
        'PATCH /api/v1/live2d-projects/:id/active-version',
        'GET /api/v1/live2d-project-versions/:id',
        'GET /api/v1/live2d-project-versions/:id/documents',
        'PATCH /api/v1/live2d-project-versions/:id/stage',
        'GET /api/v1/live2d-documents/:id',
        'PATCH /api/v1/live2d-documents/:id',
        'POST /api/v1/live2d-documents/:id/undo',
        'POST /api/v1/live2d-documents/:id/redo',
        'GET /api/v1/live2d-documents/:id/operations',
        'POST /api/v1/live2d-documents/:id/edit-runs/:runId/accept',
        'POST /api/v1/live2d-documents/:id/edit-runs/:runId/reject',
        'POST /api/v1/live2d-documents/:id/preparation/prompt-proposals',
        'PUT /api/v1/live2d-documents/:id/preparation/board-prompt',
        'POST /api/v1/live2d-documents/:id/preparation/board-generations',
        'POST /api/v1/live2d-documents/:id/preparation/source-uploads',
        'POST /api/v1/live2d-documents/:id/layer-agent-runs',
        'GET /api/v1/live2d-documents/:id/layer-agent-runs',
        'POST /api/v1/live2d-documents/:id/layer-state-runs',
        'POST /api/v1/live2d-documents/:id/rig-agent-runs',
        'GET /api/v1/live2d-documents/:id/rig-agent-runs',
        'GET /api/v1/live2d-documents/:id/edit-runs',
        'POST /api/v1/live2d-project-versions/:id/layers/psd',
        'POST /api/v1/live2d-project-versions/:id/layers/see-through-runs',
        'GET /api/v1/live2d-project-versions/:id/layers/candidates',
        'GET /api/v1/live2d-project-versions/:id/layers/see-through-modes',
        'GET /api/v1/live2d-project-versions/:id/layers/runs',
        'POST /api/v1/live2d-project-versions/:id/builds',
        'GET /api/v1/live2d-project-versions/:id/builds',
        'POST /api/v1/live2d-project-versions/:id/model-imports',
        'GET /api/v1/model-builds/:id',
        'GET /api/v1/model-builds/:id/preview',
        'POST /api/v1/model-builds/:id/stage-validation',
        'POST /api/v1/live2d-project-versions/:id/handoff-ready'
      ])
    )
  })
})

it('does not declare removed legacy preparation operations', () => {
  const paths = manifest.map((operation) => `${operation.method} ${operation.path}`)
  expect(paths).not.toEqual(
    expect.arrayContaining([
      'POST /api/v1/live2d-project-versions/:id/preparation/audits',
      'GET /api/v1/live2d-project-versions/:id/preparation/audits',
      'GET /api/v1/live2d-project-versions/:id/preparation/audits/:auditId',
      'POST /api/v1/live2d-project-versions/:id/preparation/audits/:auditId/decisions',
      'POST /api/v1/live2d-project-versions/:id/preparation/ready',
      'POST /api/v1/live2d-documents/:id/preparation-plan-runs',
      'POST /api/v1/live2d-documents/:id/ready-art-runs',
      'POST /api/v1/live2d-documents/:id/ready-art-uploads'
    ])
  )
})

describe('openapi agent operations', () => {
  it('covers agent runs, tool settings, user tasks and local approvals', () => {
    const group = manifest.filter((operation) => operation.group === 'agent')
    expect(group).toHaveLength(20 + assistantToolRoutes.length)
    expect(group.map((operation) => `${operation.method} ${operation.path}`)).toEqual(
      expect.arrayContaining([
        ...assistantToolRoutes,
        'GET /api/v1/agent-runtime/capabilities',
        'POST /api/v1/agent-runs',
        'GET /api/v1/agent-runs/:id',
        'GET /api/v1/agent-runs/:id/children',
        'GET /api/v1/agent-runs/:id/approvals/pending',
        'POST /api/v1/agent-runs/:id/interrupt',
        'POST /api/v1/agent-runs/:id/resume',
        'POST /api/v1/agent-runs/:id/steer',
        'POST /api/v1/agent-runs/:id/inject-context',
        'POST /api/v1/agent-runs/:id/answers',
        'GET /api/v1/agent-runs/:id/events',
        'GET /api/v1/agent-runs/:id/events/history',
        'POST /api/v1/agent-sessions',
        'GET /api/v1/agent-sessions/:id',
        'PATCH /api/v1/agent-sessions/:id',
        'POST /api/v1/agent-approvals/:id/decide',
        'GET /api/v1/agent-approvals/:id',
        'POST /api/v1/skills/:id/:version/approve'
      ])
    )
  })
})

describe('openapi document', () => {
  it('generates and validates all operations', async () => {
    validateManifest(manifest)
    const doc = buildOpenApiDocument() as any
    expect(doc.info.title).toBe(OPENAPI_TITLE)
    expect(doc.security).toEqual([{ bearerAuth: [] }])
    const methods = new Set(['get', 'post', 'patch', 'put', 'delete'])
    const operations = Object.values(doc.paths as Record<string, Record<string, unknown>>).flatMap((path) =>
      Object.entries(path).filter(([method]) => methods.has(method))
    )
    expect(operations).toHaveLength(manifest.length)
    expect(
      new Set(operations.map(([, operation]) => (operation as { operationId: string }).operationId)).size
    ).toBe(manifest.length)
    await expect(validateOpenApi(doc)).resolves.toBeUndefined()
  })

  it('documents 403 permission failures as ProblemDetails for every operation', () => {
    const doc = buildOpenApiDocument() as any
    for (const operations of Object.values(doc.paths as Record<string, Record<string, unknown>>)) {
      for (const operation of Object.values(operations)) {
        const problem = (operation as { responses: Record<string, any> }).responses['403']
        expect(problem.description).toBe('Problem details')
        expect(problem.content['application/problem+json'].schema).toEqual({
          $ref: '#/components/schemas/ProblemDetails'
        })
        expect(problem.content['application/json']).toBeUndefined()
      }
    }
    const decide = doc.paths['/api/v1/agent-approvals/{id}/decide'].post
    expect(decide.responses['403'].content['application/problem+json']).toBeDefined()
  })

  it('matches the real Fastify route set', async () => {
    const routes = await collectRegisteredRoutes()
    expect(() => assertManifestCoverage(manifest, routes)).not.toThrow()
  })

  it('documents the optional expected hash on skill approval', () => {
    const doc = buildOpenApiDocument() as any
    const approve = doc.paths['/api/v1/skills/{id}/{version}/approve'].post
    const schema = approve.requestBody.content['application/json'].schema
    expect(schema.properties.expectedHash).toMatchObject({
      type: 'string',
      pattern: expect.stringContaining('[0-9a-f]')
    })
    expect(schema.required ?? []).not.toContain('expectedHash')
  })

  it('documents multipart, binary, and SSE content', () => {
    const doc = buildOpenApiDocument() as any
    expect(doc.paths['/api/v1/assets'].post.requestBody.content['multipart/form-data']).toBeDefined()
    expect(
      doc.paths['/api/v1/art-projects/{id}/prompt-inputs'].post.requestBody.content['multipart/form-data']
        .schema.properties.metadata
    ).toBeDefined()
    expect(
      doc.paths['/api/v1/assets/{id}/content'].get.responses['200'].content['image/png'].schema.format
    ).toBe('binary')
    expect(doc.paths['/api/v1/events'].get.responses['200'].content['text/event-stream']).toBeDefined()
  })

  it('rejects an invalid OpenAPI document', async () => {
    await expect(validateOpenApi({ openapi: '3.0.3' })).rejects.toThrow()
  })

  it('committed OpenAPI file matches the generator', async () => {
    expect(readFileSync(OPENAPI_OUTPUT, 'utf8')).toBe(await renderOpenApi())
  })
})

it('declares the conditional rig binding action and capability query', () => {
  const bind = manifest.find((op) => op.path === '/api/v1/live2d-documents/:id/bind')
  expect(bind).toMatchObject({ method: 'POST', headers: ['if-match'], responseHeaders: ['etag'] })
  expect(manifest).toContainEqual(
    expect.objectContaining({ path: '/api/v1/live2d/rig-capabilities', method: 'GET' })
  )
})
