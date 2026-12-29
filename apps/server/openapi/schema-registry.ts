import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createGenerator } from 'ts-json-schema-generator'
import { zodToJsonSchema } from 'zod-to-json-schema'
import { z } from 'zod'
import {
  fileGrantTargetSchema,
  fileRootSchema,
  fileSourceSchema,
  webSourceSchema,
  toolSettingSchema,
  approvalReviewKindSchema,
  userTaskDtoSchema,
  userTaskNoticeSchema,
  AGENT_SESSION_RUN_LIMIT,
  CHILD_RUN_LIMIT,
  characterBriefVersionSchema,
  promptOperationSchema,
  promptReferenceSchema,
  promptRequirementSchema,
  promptSpecSchema,
  providerCapabilitiesSchema,
  providerModelProfileSchema,
  skillDtoSchema,
  live2dFacialExpressionResultSchema,
  live2dFacialPartsViewSchema
} from '@agent2live/contracts'
import {
  archivedGenerationRequestSchema,
  generationRequestSchema,
  referencePlanSchema
} from '../src/domains/artwork'
import { API_TIMESTAMP_KEYS } from '../src/platform/http/api-json'
import { responseTypeNames, type ResponseTypeName } from './response-types'
import { applySchemaMeta, schemaMeta } from './schema-meta'

export type JsonSchemaObject = Record<string, unknown>

const HERE = fileURLToPath(new URL('.', import.meta.url))

const zodOverrides: Record<string, z.ZodTypeAny> = {
  FileGrantCatalog: z.object({
    targets: z.array(z.object({ target: fileGrantTargetSchema, label: z.string() })),
    grants: z.array(fileRootSchema.extend({ target: fileGrantTargetSchema }))
  }),
  AssistantToolStatuses: z.array(toolSettingSchema.innerType().extend({ reason: z.string().nullable() })),
  PendingToolReviews: z.array(
    z.object({
      id: z.string(),
      toolId: z.string(),
      assistant: z.string(),
      scopeId: z.string(),
      preview: z.string(),
      surface: z.literal('review'),
      reviewKind: approvalReviewKindSchema
    })
  ),
  WebSettings: z.object({
    selected: z.string().nullable(),
    available: z.boolean(),
    candidates: z.array(
      z.object({
        modelName: z.string(),
        schemaHash: z.string(),
        serverHash: z.string(),
        serverId: z.string(),
        toolName: z.string(),
        approved: z.boolean()
      })
    )
  }),
  WebSourceListResponse: z.object({ sources: z.array(webSourceSchema) }),
  UserTaskDto: userTaskDtoSchema,
  UserTaskListResponse: z.object({ items: z.array(userTaskDtoSchema) }),
  UserTaskNoticeResponse: z.object({ items: z.array(userTaskNoticeSchema) }),
  CharacterBriefVersion: characterBriefVersionSchema,
  PromptRequirement: promptRequirementSchema,
  PromptSpecV2: promptSpecSchema,
  PromptReference: promptReferenceSchema,
  PromptOperation: promptOperationSchema,
  ProviderCapabilities: providerCapabilitiesSchema,
  ProviderModelProfile: providerModelProfileSchema,
  GenerationRequest: generationRequestSchema,
  GenerationRequestArchive: archivedGenerationRequestSchema,
  ReferencePlan: referencePlanSchema,
  SkillApprovalResponse: skillDtoSchema,
  Live2DFacialExpressionResultListResponse: z.object({
    items: z.array(live2dFacialExpressionResultSchema)
  }),
  Live2DFacialPartsViewResponse: live2dFacialPartsViewSchema
}

const ref = (name: string): JsonSchemaObject => ({ $ref: `#/definitions/${name}` })

const convertZodSchema = zodToJsonSchema as unknown as ZodToJsonSchema

const propertyPatches: Array<{
  type: ResponseTypeName
  path: string[]
  schema: JsonSchemaObject
}> = [
  {
    type: 'PromptSuggestionDto',
    path: ['properties', 'fileSources'],
    schema: zodSchemaToJsonSchema(z.array(fileSourceSchema))
  },
  {
    type: 'PromptSuggestionDto',
    path: ['properties', 'webSources'],
    schema: zodSchemaToJsonSchema(z.array(webSourceSchema))
  },
  { type: 'PromptDraftDto', path: ['properties', 'state'], schema: ref('PromptSpecV2') },
  { type: 'PromptVersionDto', path: ['properties', 'state'], schema: ref('PromptSpecV2') },
  {
    type: 'PromptVersionDto',
    path: ['properties', 'references'],
    schema: { type: 'array', items: ref('PromptReference') }
  },
  {
    type: 'PromptReverseResultDto',
    path: ['properties', 'state'],
    schema: { anyOf: [ref('PromptSpecV2'), { type: 'null' }] }
  },
  {
    type: 'PromptSuggestionDto',
    path: ['properties', 'operations'],
    schema: { type: 'array', items: ref('PromptOperation') }
  },
  { type: 'PromptSyncResultDto', path: ['properties', 'state'], schema: ref('PromptSpecV2') },
  {
    type: 'PromptInputSubmissionDto',
    path: ['properties', 'requirements'],
    schema: { type: 'array', items: ref('PromptRequirement') }
  },
  {
    type: 'GenerationDto',
    path: ['properties', 'request'],
    schema: { anyOf: [ref('GenerationRequest'), ref('GenerationRequestArchive'), { type: 'null' }] }
  },
  {
    type: 'ProviderConnectionDto',
    path: ['properties', 'models'],
    schema: { type: 'array', items: ref('ProviderModelProfile') }
  },
  {
    type: 'ProviderModelListDto',
    path: ['properties', 'items'],
    schema: { type: 'array', items: ref('ProviderModelProfile') }
  },
  {
    type: 'CharacterBriefVersionListResponse',
    path: ['properties', 'items'],
    schema: { type: 'array', items: ref('CharacterBriefVersion') }
  },
  {
    type: 'PromptVersionListResponse',
    path: ['properties', 'items'],
    schema: { type: 'array', items: ref('PromptVersionSummary') }
  },
  {
    type: 'PromptReverseResultListResponse',
    path: ['properties', 'items'],
    schema: { type: 'array', items: ref('PromptReverseResultDto') }
  },
  {
    type: 'GenerationListResponse',
    path: ['properties', 'items'],
    schema: { type: 'array', items: ref('GenerationDto') }
  },
  {
    type: 'JobEventListResponse',
    path: ['properties', 'items'],
    schema: { type: 'array', items: ref('JobEventDto') }
  },
  {
    type: 'ProviderListResponse',
    path: ['properties', 'items'],
    schema: { type: 'array', items: ref('ProviderConnectionDto') }
  },
  {
    type: 'CharacterBackupListResponse',
    path: ['properties', 'items'],
    schema: { type: 'array', items: ref('CharacterBackupDto') }
  },
  {
    type: 'AgentChildRunListResponse',
    path: ['properties', 'items'],
    schema: { type: 'array', items: ref('AgentRunResponse'), maxItems: CHILD_RUN_LIMIT }
  },
  {
    type: 'AgentDefinitionDebugListResponse',
    path: ['properties', 'items'],
    schema: { type: 'array', items: ref('AgentDefinitionDebugDto'), maxItems: 512 }
  },
  {
    type: 'AgentRunResponse',
    path: ['properties', 'depth'],
    schema: { type: 'integer', minimum: 0, maximum: 8 }
  },
  {
    type: 'AgentSessionResponse',
    path: ['properties', 'runs'],
    schema: { type: 'array', items: ref('AgentRunResponse'), maxItems: AGENT_SESSION_RUN_LIMIT }
  },
  {
    type: 'AgentSessionSummaryListResponse',
    path: ['properties', 'items'],
    schema: { type: 'array', items: ref('AgentSessionSummaryResponse'), maxItems: 100 }
  }
]

type ZodToJsonSchema = (
  schema: z.ZodTypeAny,
  options: { target: 'openApi3'; $refStrategy: 'none' }
) => JsonSchemaObject

/**
 * zod-to-json-schema 把 tuple 写成数组式 items，OpenAPI 3.0 只接受单一 items schema。
 * tuple 在契约里都是定长简单值，这里统一折叠为同构 items 并保留长度约束。
 */
function normalizeTupleItems(node: unknown): void {
  if (node === null || typeof node !== 'object') return
  if (Array.isArray(node)) {
    for (const entry of node) normalizeTupleItems(entry)
    return
  }
  const record = node as JsonSchemaObject
  const items = record.items
  if (Array.isArray(items)) {
    const schemas = items as JsonSchemaObject[]
    const first = schemas[0]
    const homogeneous =
      schemas.length > 0 && schemas.every((schema) => JSON.stringify(schema) === JSON.stringify(first))
    record.items = homogeneous ? first : { anyOf: schemas }
    record.minItems = schemas.length
    record.maxItems = schemas.length
    delete record.additionalItems
  }
  for (const value of Object.values(record)) normalizeTupleItems(value)
}

export function zodSchemaToJsonSchema(schema: z.ZodTypeAny): JsonSchemaObject {
  const result = convertZodSchema(schema, {
    target: 'openApi3',
    $refStrategy: 'none'
  })
  delete result.$schema
  normalizeTupleItems(result)
  return result
}

function setPath(target: JsonSchemaObject, path: string[], value: JsonSchemaObject): void {
  let cursor = target
  for (const key of path.slice(0, -1)) {
    const next = cursor[key]
    if (next === null || typeof next !== 'object' || Array.isArray(next)) {
      throw new Error(`schema patch path missing: ${path.join('.')}`)
    }
    cursor = next as JsonSchemaObject
  }
  const last = path[path.length - 1]!
  cursor[last] = value
}

const SSE_TIMESTAMP_EXEMPT = new Set(['SseEvent'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function convertTimestampNode(node: JsonSchemaObject): void {
  const type = node.type
  if (Array.isArray(type)) {
    const nullable = type.includes('null')
    if (type.some((item) => item === 'integer' || item === 'number')) {
      node.type = 'string'
      node.format = 'date-time'
      if (nullable) node.nullable = true
    }
    return
  }
  if (type === 'integer' || type === 'number') {
    node.type = 'string'
    node.format = 'date-time'
    delete node.minimum
    delete node.maximum
    delete node.exclusiveMinimum
    delete node.exclusiveMaximum
    return
  }
  if (Array.isArray(node.anyOf)) {
    for (const branch of node.anyOf) {
      if (isRecord(branch) && (branch.type === 'integer' || branch.type === 'number')) {
        branch.type = 'string'
        branch.format = 'date-time'
      }
    }
  }
}

function walk(node: unknown, key?: string): void {
  if (Array.isArray(node)) {
    for (const child of node) walk(child)
    return
  }
  if (!isRecord(node)) return
  if (key && API_TIMESTAMP_KEYS.has(key)) convertTimestampNode(node)
  for (const [childKey, child] of Object.entries(node)) walk(child, childKey)
}

function normalizeNode(node: unknown): void {
  if (Array.isArray(node)) {
    for (const child of node) normalizeNode(child)
    return
  }
  if (!isRecord(node)) return
  delete node.$schema
  delete node.$id
  if (Array.isArray(node.type)) {
    const types = node.type.filter((item) => item !== 'null')
    const hadNull = types.length !== node.type.length
    node.type = types.length === 1 ? types[0] : types
    if (hadNull) node.nullable = true
  }
  if ('const' in node) {
    node.enum = [node.const]
    delete node.const
  }
  for (const key of ['anyOf', 'oneOf'] as const) {
    const branches = node[key]
    if (!Array.isArray(branches)) continue
    const nonNull = branches.filter((branch) => !(isRecord(branch) && branch.type === 'null'))
    if (nonNull.length !== branches.length) {
      node.nullable = true
      if (nonNull.length === 1) {
        Object.assign(node, nonNull[0])
        delete node[key]
      } else {
        node[key] = nonNull
      }
    }
  }
  for (const key of [
    'if',
    'then',
    'else',
    'dependentSchemas',
    'dependentRequired',
    'patternProperties',
    'propertyNames',
    'unevaluatedProperties',
    'contentMediaType',
    'contentEncoding'
  ]) {
    delete node[key]
  }
  if (typeof node.$ref === 'string') {
    node.$ref = node.$ref.replace('#/definitions/', '#/components/schemas/')
  }
  for (const child of Object.values(node)) normalizeNode(child)
}

function finalizeResponseSchemas(
  definitions: Record<string, JsonSchemaObject>
): Record<string, JsonSchemaObject> {
  for (const [name, schema] of Object.entries(definitions)) {
    if (!SSE_TIMESTAMP_EXEMPT.has(name)) walk(schema)
    normalizeNode(schema)
  }
  return definitions
}

export function buildResponseSchemas(): Record<string, JsonSchemaObject> {
  const generator = createGenerator({
    path: resolve(HERE, 'response-types.ts'),
    tsconfig: resolve(HERE, '../tsconfig.json'),
    type: '*',
    skipTypeCheck: true,
    additionalProperties: false
  })
  const generated = generator.createSchema('*') as {
    definitions?: Record<string, JsonSchemaObject>
  }
  const definitions: Record<string, JsonSchemaObject> = { ...(generated.definitions ?? {}) }

  for (const [name, schema] of Object.entries(zodOverrides)) {
    definitions[name] = zodSchemaToJsonSchema(schema)
  }
  for (const patch of propertyPatches) {
    const target = definitions[patch.type]
    if (!target) throw new Error(`missing response type for patch: ${patch.type}`)
    setPath(target, patch.path, patch.schema)
  }
  for (const name of responseTypeNames) {
    if (!definitions[name]) throw new Error(`missing response schema: ${name}`)
  }
  delete definitions.ResponseTypeName
  const finalized = finalizeResponseSchemas(definitions)
  applySchemaMeta(finalized, schemaMeta)
  return finalized
}

export { responseTypeNames } from './response-types'
export type { ResponseTypeName } from './response-types'
