import Fastify, { type FastifyInstance, type FastifyRequest, type RouteOptions } from 'fastify'
import cors from '@fastify/cors'
import type Database from 'better-sqlite3'
import { API_CLIENT_CONTRACT_HEADER, API_CLIENT_CONTRACT_VERSION, newId } from '@agent2live/contracts'
import { createLogger } from '@agent2live/logging'
import { bearerToken, tokenMatches } from './auth'
import { latestMigrationVersion } from '../platform/db/migrate'
import { AppError, problemFor } from '../platform/errors'
import { openEventStream } from '../platform/events/sse'
import { EventStore } from '../platform/events/store'
import { apiJsonSerializer } from '../platform/http/api-json'
import { toAppError } from '../platform/http/errors'
import { isAllowedCorsOrigin } from '../platform/http/origin'
import { registerFileGrantRoutes } from '../application/tools/file-grant-routes'
import { registerWebRoutes } from '../application/tools/web-routes'
import { registerUserTaskRoutes } from '../application/tools/user-task-routes'
import { registerToolSettings } from '../application/tools/tool-settings'
import { registerAgentRunRoutes } from '../application/agent/routes'
import { registerAgentManagementRoutes } from '../application/agent/management-routes'
import { createAgentObservability } from '../application/agent/observability'
import { registerAgentAuditRoutes } from '../application/agent/observability-routes'
import { registerSystemManagementRoutes } from '../application/system-management'
import {
  registerArtVersionRoutes,
  registerForkRoutes,
  registerGenerationRoutes,
  registerPromptReverseRoutes
} from '../domains/artwork'
import { registerAssetRoutes } from '../platform/routes/assets'
import { registerBackupRoutes } from '../domains/character'
import { registerCharacterRoutes } from '../domains/character'
import { registerJobRoutes } from '../platform/routes/jobs'
import {
  registerLive2DLayerRoutes,
  registerLive2DPreparationRoutes,
  registerLive2DRigRoutes,
  registerLive2DRoutes
} from '../domains/live2d'
import { registerMultipart } from '../platform/routes/multipart'
import { registerProjectRoutes } from '../domains/character'
import {
  registerPromptRoutes,
  registerPromptSuggestionRoutes,
  registerPromptSyncRoutes
} from '../domains/prompt'
import { registerProviderRoutes } from '../domains/provider'
import {
  registerPetChatRoutes,
  registerPetLaunchRoutes,
  registerPetMemoryRoutes,
  registerPetModelImportRoutes,
  registerPetTaskRoutes,
  registerPetRoutes
} from '../domains/pet'
import { registerSkillRoutes } from '../application/skills/routes'
import { registerExtensionRoutes } from '../application/extensions'
import type { Services } from './container'

export interface AppOptions {
  token: string
  dataDir?: string
  db?: Database.Database
  eventStore?: EventStore
  services?: Services
  /** 仅供内部调试控制台；生产默认不注册工作台定义目录。 */
  exposeDefinitionDebug?: boolean
  onRoute?: (route: RouteOptions) => void
  /** 受限上报凭证校验；默认使用组合根中外部任务服务的凭证表。 */
  verifyReporterToken?: (token: string) => { source: 'claude' | 'codex'; installationId: string } | null
}

declare module 'fastify' {
  interface FastifyRequest {
    traceId: string
    reporterBinding: { source: 'claude' | 'codex'; installationId: string } | null
  }
  interface FastifyInstance {
    eventStore: EventStore | null
  }
}

const log = createLogger({ level: process.env.LOG_LEVEL ?? 'info' })

type ReporterVerifier = (token: string) => { source: 'claude' | 'codex'; installationId: string } | null

function resolveReporterVerifier(options: AppOptions): ReporterVerifier | undefined {
  if (options.verifyReporterToken !== undefined) return options.verifyReporterToken
  const services = options.services
  return services === undefined
    ? undefined
    : (token: string) => services.externalTasks.verifyReporterToken(token)
}

function isReporterRoute(request: FastifyRequest): boolean {
  return request.method === 'POST' && request.url.split('?')[0] === '/api/v1/external-task-events'
}

function installRequestAuth(app: FastifyInstance, options: AppOptions): void {
  const verifyReporterToken = resolveReporterVerifier(options)
  app.addHook('onRequest', async (request, reply) => {
    request.traceId = newId('trace')
    reply.header('x-request-id', request.id)
    reply.header('x-trace-id', request.traceId)
    reply.header('cache-control', 'no-store')
    if (request.method === 'OPTIONS') return
    const supplied = bearerToken(request.headers.authorization)
    if (supplied && tokenMatches(options.token, supplied)) return
    if (supplied && verifyReporterToken !== undefined && isReporterRoute(request)) {
      const binding = verifyReporterToken(supplied)
      if (binding === null) throw new AppError('AUTH_LOCAL_TOKEN_INVALID')
      request.reporterBinding = binding
      return
    }
    throw new AppError('AUTH_LOCAL_TOKEN_INVALID')
  })
}

function stripLegacyIncompatibleFields(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripLegacyIncompatibleFields)
  if (value === null || typeof value !== 'object') return value
  const projected: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'expressionMeta') continue
    projected[key] = stripLegacyIncompatibleFields(child)
  }
  return projected
}

export function buildApp(options: AppOptions): FastifyInstance {
  const app = Fastify({
    logger: false,
    genReqId: () => newId('request'),
    bodyLimit: 32 * 1024 * 1024
  })
  if (options.onRoute) app.addHook('onRoute', options.onRoute)

  app.decorateRequest('traceId', '')
  app.decorateRequest('reporterBinding', null)
  // API JSON is the only HTTP boundary that converts domain milliseconds to RFC 3339.
  // SSE frames bypass this serializer because they are written to the hijacked raw stream.
  app.setReplySerializer(apiJsonSerializer)

  void app.register(cors, {
    origin: (origin, callback) => {
      if (isAllowedCorsOrigin(origin)) {
        callback(null, true)
      } else {
        callback(new Error('origin not allowed'), false)
      }
    },
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: [
      'authorization',
      'content-type',
      'if-match',
      'idempotency-key',
      'last-event-id',
      API_CLIENT_CONTRACT_HEADER
    ],
    maxAge: 600
  })

  installRequestAuth(app, options)

  // 旧桌面客户端按旧严格 schema 读取准备文档：缺少契约版本头时投影掉新增可选元数据。
  app.addHook('onSend', async (request, reply, payload) => {
    if (request.headers[API_CLIENT_CONTRACT_HEADER] === API_CLIENT_CONTRACT_VERSION) return payload
    if (!request.url.startsWith('/api/v1/')) return payload
    if (typeof payload !== 'string' || !payload.includes('"expressionMeta"')) return payload
    if (!String(reply.getHeader('content-type') ?? '').includes('json')) return payload
    try {
      return JSON.stringify(stripLegacyIncompatibleFields(JSON.parse(payload) as unknown))
    } catch {
      return payload
    }
  })

  app.addHook('onResponse', async (request, reply) => {
    log.info(
      {
        method: request.method,
        url: request.url.split('?')[0],
        status: reply.statusCode,
        requestId: request.id,
        traceId: request.traceId
      },
      'request completed'
    )
  })

  const eventStore = options.eventStore ?? (options.db ? new EventStore(options.db) : null)
  app.decorate('eventStore', eventStore)

  app.get('/health', async () => {
    const body: Record<string, unknown> = {
      schemaVersion: 'health/1',
      ok: true,
      pid: process.pid,
      uptimeMs: Math.round(process.uptime() * 1000),
      startedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
      runtime: {
        node: process.versions.node,
        modules: process.versions.modules,
        electron: process.versions.electron ?? null
      },
      data: { db: Boolean(options.db), events: Boolean(eventStore) }
    }
    if (options.db) {
      body.db = {
        schemaVersion: 'sqlite/1',
        migration: latestMigrationVersion(options.db),
        wal: options.db.pragma('journal_mode', { simple: true }) === 'wal',
        vectorDim: 768
      }
    }
    return body
  })

  if (eventStore) {
    app.get('/api/v1/events', async (request, reply) => {
      openEventStream(request, reply, eventStore)
    })
  }

  // All domain routes live in a single root plugin so multipart is registered
  // exactly once and `request.parts()` stays decorated across route groups.
  const services = options.services
  if (services) {
    registerDomainRoutes(app, services, options)
  }

  app.setNotFoundHandler((request, _reply) => {
    throw new AppError('RESOURCE_NOT_FOUND', { resource: request.url.split('?')[0] })
  })

  app.setErrorHandler((error, request, reply) => {
    const appError = toAppError(error)
    const problem = problemFor(appError, {
      requestId: request.id,
      traceId: request.traceId,
      instance: request.url
    })
    if (problem.status >= 500) {
      log.error({ err: error, requestId: request.id, traceId: request.traceId }, 'request failed')
    }
    void reply.status(problem.status).type('application/problem+json').send(problem)
  })

  return app
}

/** Agent 运行、审计与管理路由同组注册；审计端点只在调试台启用时暴露。 */
function registerAgentApplicationRoutes(
  scope: FastifyInstance,
  services: Services,
  options: { exposeDefinitionDebug?: boolean }
): void {
  registerAgentRunRoutes(scope, {
    harness: services.agent.harness,
    sandbox: services.agent.sandbox,
    store: services.agent.store,
    listAgentDefinitions: () => services.agent.listAgentDefinitions(),
    exposeDefinitionDebug: options.exposeDefinitionDebug === true,
    onRunCreated: (run) => services.artworkAgent?.watch(run.id)
  })
  if (options.exposeDefinitionDebug === true) {
    registerAgentAuditRoutes(scope, {
      observability: createAgentObservability({
        store: services.agent.store,
        listAgentDefinitions: () => services.agent.listAgentDefinitions(),
        sideEffectOf: (toolId) => services.agent.sideEffectOf(toolId)
      })
    })
  }
  registerAgentManagementRoutes(scope, {
    externalAgents: services.externalAgents
  })
  registerSystemManagementRoutes(scope, {
    permissions: services.permissions,
    about: services.about
  })
}

export function registerDomainRoutes(
  app: FastifyInstance,
  services: Services,
  options: Pick<AppOptions, 'exposeDefinitionDebug' | 'db'> = {}
): void {
  app.register(async (scope) => {
    await registerMultipart(scope)
    if (services.fileGrants && options.db) registerFileGrantRoutes(scope, services.fileGrants, options.db)
    if (services.webResearch) registerWebRoutes(scope, services.webResearch)
    if (services.userTasks) registerUserTaskRoutes(scope, services.userTasks)
    if (services.toolSettings) registerToolSettings(scope, services.toolSettings)
    registerAgentApplicationRoutes(scope, services, options)
    registerSkillRoutes(scope, {
      skills: services.skills,
      installer: services.skillInstaller
    })
    registerExtensionRoutes(scope, {
      extensions: services.extensions,
      customTools: services.customTools,
      mcpImports: services.mcpImports
    })
    registerAssetRoutes(scope, services.assets)
    registerPromptRoutes(scope, {
      inputs: services.inputs,
      drafts: services.drafts,
      versions: services.versions,
      idempotency: services.idempotency
    })
    registerCharacterRoutes(scope, {
      characters: services.characters,
      characterBriefs: services.briefs,
      projects: services.projects
    })
    registerProjectRoutes(scope, {
      projects: services.projects,
      projectTree: services.projectTree
    })
    registerProviderRoutes(scope, {
      connections: services.providerConnections,
      probes: services.providerProbes,
      models: services.providerModels,
      secrets: services.secrets,
      idempotency: services.idempotency
    })
    registerJobRoutes(scope, services.jobs)
    registerPromptReverseRoutes(scope, { promptReverse: services.reverse })
    registerPromptSuggestionRoutes(scope, { promptSuggestions: services.suggestions })
    registerPromptSyncRoutes(scope, { promptSync: services.promptSync })
    registerGenerationRoutes(scope, {
      generations: services.generations,
      idempotency: services.idempotency,
      agent: services.agent.harness,
      artworkAgent: services.artworkAgent
    })
    registerArtVersionRoutes(scope, {
      artVersions: services.artVersions,
      idempotency: services.idempotency
    })
    registerLive2DRoutes(scope, {
      live2dProjects: services.live2dProjects,
      live2dDocuments: services.live2dDocuments,
      live2dEditRuns: services.live2dEditRuns,
      idempotency: services.idempotency
    })
    registerLive2DPreparationRoutes(scope, {
      live2dPreparation: services.live2dPreparation,
      live2dPreparationPlanner: services.live2dPreparationPlanner,
      live2dReadyArt: services.live2dReadyArt,
      live2dBoardPrompt: services.live2dBoardPrompt,
      live2dBoardGeneration: services.live2dBoardGeneration,
      live2dDocuments: services.live2dDocuments,
      live2dEditRuns: services.live2dEditRuns
    })
    registerLive2DLayerRoutes(scope, {
      live2dLayerImports: services.live2dLayerImports,
      live2dLayerAgent: services.live2dLayerAgent,
      live2dSeeThrough: services.live2dSeeThrough,
      live2dFacialResults: services.live2dFacialResults,
      live2dFacialParts: services.live2dFacialParts
    })
    registerLive2DRigRoutes(scope, services)
    registerPetModelImportRoutes(scope, { modelImports: services.petModelImports })
    registerPetLaunchRoutes(scope, { launches: services.petLaunches })
    registerPetChatRoutes(scope, { chat: services.petChat })
    registerPetMemoryRoutes(scope, { memories: services.petMemories })
    registerPetTaskRoutes(scope, { tasks: services.externalTasks })
    registerPetRoutes(scope, { pets: services.pets, idempotency: services.idempotency })
    registerForkRoutes(scope, {
      forks: services.forks,
      idempotency: services.idempotency
    })
    registerBackupRoutes(scope, {
      backups: services.backups,
      jobs: services.jobs,
      idempotency: services.idempotency
    })
  })
}
