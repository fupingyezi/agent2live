import Fastify, { type FastifyInstance, type RouteOptions } from 'fastify'
import cors from '@fastify/cors'
import type Database from 'better-sqlite3'
import { newId } from '@agent2live/contracts'
import { createLogger } from '@agent2live/logging'
import { bearerToken, tokenMatches } from './auth'
import { latestMigrationVersion } from './platform/db/migrate'
import { AppError, problemFor } from './platform/errors'
import { openEventStream } from './platform/events/sse'
import { EventStore } from './platform/events/store'
import { apiJsonSerializer } from './platform/http/api-json'
import { toAppError } from './platform/http/errors'
import { isAllowedCorsOrigin } from './platform/http/origin'
import { registerAgentRunRoutes } from './agent/routes'
import { registerArtVersionRoutes } from './routes/art-versions'
import { registerAssetRoutes } from './platform/routes/assets'
import { registerBackupRoutes } from './domains/character'
import { registerCharacterRoutes } from './domains/character'
import { registerForkRoutes } from './routes/forks'
import { registerGenerationRoutes } from './routes/generations'
import { registerJobRoutes } from './platform/routes/jobs'
import { registerLive2DRoutes } from './routes/live2d'
import { registerLive2DLayerRoutes } from './routes/live2d-layers'
import { registerLive2DPreparationRoutes } from './routes/live2d-preparation'
import { registerLive2DRigRoutes } from './routes/live2d-rig'
import { registerMultipart } from './platform/routes/multipart'
import { registerProjectRoutes } from './domains/character'
import { registerPromptRoutes } from './routes/prompt'
import { registerPromptReverseRoutes } from './routes/prompt-reverse'
import { registerPromptSuggestionRoutes } from './routes/prompt-suggestions'
import { registerPromptSyncRoutes } from './routes/prompt-sync'
import { registerProviderRoutes } from './domains/provider'
import { registerSkillRoutes } from './skills/routes'
import type { Services } from './services/container'

export interface AppOptions {
  token: string
  dataDir?: string
  db?: Database.Database
  eventStore?: EventStore
  services?: Services
  onRoute?: (route: RouteOptions) => void
}

declare module 'fastify' {
  interface FastifyRequest {
    traceId: string
  }
  interface FastifyInstance {
    eventStore: EventStore | null
  }
}

const log = createLogger({ level: process.env.LOG_LEVEL ?? 'info' })

export function buildApp(options: AppOptions): FastifyInstance {
  const app = Fastify({
    logger: false,
    genReqId: () => newId('request'),
    bodyLimit: 32 * 1024 * 1024
  })
  if (options.onRoute) app.addHook('onRoute', options.onRoute)

  app.decorateRequest('traceId', '')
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
    allowedHeaders: ['authorization', 'content-type', 'if-match', 'idempotency-key', 'last-event-id'],
    maxAge: 600
  })

  app.addHook('onRequest', async (request, reply) => {
    request.traceId = newId('trace')
    reply.header('x-request-id', request.id)
    reply.header('x-trace-id', request.traceId)
    reply.header('cache-control', 'no-store')
    if (request.method === 'OPTIONS') return
    const supplied = bearerToken(request.headers.authorization)
    if (!supplied || !tokenMatches(options.token, supplied)) {
      throw new AppError('AUTH_LOCAL_TOKEN_INVALID')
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
    registerDomainRoutes(app, services)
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

export function registerDomainRoutes(app: FastifyInstance, services: Services): void {
  app.register(async (scope) => {
    await registerMultipart(scope)
    registerAgentRunRoutes(scope, {
      harness: services.agent.harness,
      sandbox: services.agent.sandbox,
      store: services.agent.store,
      listAgentDefinitions: () => services.agent.listAgentDefinitions(),
      onRunCreated: (run) => services.artworkAgent?.watch(run.id)
    })
    registerSkillRoutes(scope, { skills: services.skills })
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
      live2dSeeThrough: services.live2dSeeThrough
    })
    registerLive2DRigRoutes(scope, {
      live2dBuildJobs: services.live2dBuildJobs,
      live2dBuilds: services.live2dBuilds,
      live2dModelImports: services.live2dModelImports,
      live2dModelPreviews: services.live2dModelPreviews,
      live2dRigAgent: services.live2dRigAgent
    })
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
