import { describe, expect, it } from 'vitest'
import { buildApp } from '../../../src/app/app'
import { createServices } from '../../../src/app/container'
import { StaticSecretResolver } from '../../../src/platform/services/secret-resolver'
import { createTestDatabase } from '../../helpers/app'

const SERVICE_KEYS = [
  'about',
  'agent',
  'artVersions',
  'artworkAgent',
  'assets',
  'audit',
  'backups',
  'blobs',
  'briefs',
  'characters',
  'customTools',
  'drafts',
  'extensions',
  'externalAgents',
  'externalTasks',
  'fileGrants',
  'forks',
  'generations',
  'idempotency',
  'inputs',
  'jobs',
  'live2dBoardGeneration',
  'live2dBoardPrompt',
  'live2dBuildJobs',
  'live2dBuilds',
  'live2dDocuments',
  'live2dEditRuns',
  'live2dLayerAgent',
  'live2dLayerImports',
  'live2dModelImports',
  'live2dModelPreviews',
  'live2dPreparation',
  'live2dPreparationPlanner',
  'live2dProjects',
  'live2dPsdAssets',
  'live2dReadyArt',
  'live2dRigAgent',
  'live2dRigPreview',
  'live2dSeeThrough',
  'live2dWorkers',
  'mcpImports',
  'permissions',
  'petChat',
  'petLaunches',
  'petMemories',
  'petModelImports',
  'pets',
  'projectTree',
  'projects',
  'promptSync',
  'providerConnections',
  'providerInvocations',
  'providerModels',
  'providerProbes',
  'providerRegistry',
  'reverse',
  'secrets',
  'skillInstaller',
  'skills',
  'submissions',
  'suggestions',
  'toolSettings',
  'userTasks',
  'versions',
  'webResearch',
  'withEvents'
] as const

const assistantRoutes = [
  ['GET', '/api/v1/agent-tool-settings'],
  ['PATCH', '/api/v1/agent-tool-settings'],
  ['GET', '/api/v1/agent-tool-reviews'],
  ['GET', '/api/v1/extensions/web-research'],
  ['GET', '/api/v1/file-grants'],
  ['GET', '/api/v1/user-tasks/:kind/:id'],
  ['GET', '/api/v1/agent-runs/:runId/web-sources'],
  ['PATCH', '/api/v1/extensions/web-research'],
  ['DELETE', '/api/v1/file-grants/:rootId']
] as const

describe('phase 1 production wiring', () => {
  it('constructs the complete container and registers every public route', async () => {
    const fixture = createTestDatabase()
    const events = fixture.eventStore
    const services = createServices({
      db: fixture.db,
      dataDir: fixture.dataDir,
      events,
      clock: fixture.clock,
      secrets: new StaticSecretResolver(new Map())
    })
    const app = buildApp({
      token: 'test-token-0123456789',
      dataDir: fixture.dataDir,
      db: fixture.db,
      eventStore: events,
      services
    })
    await app.ready()
    try {
      expect(Object.keys(services).sort()).toEqual([...SERVICE_KEYS])

      const routes: ReadonlyArray<readonly [string, string]> = [
        ['GET', '/api/v1/characters'],
        ['POST', '/api/v1/characters'],
        ['GET', '/api/v1/characters/:id'],
        ['PATCH', '/api/v1/characters/:id'],
        ['DELETE', '/api/v1/characters/:id'],
        ['GET', '/api/v1/characters/:id/brief-versions'],
        ['POST', '/api/v1/characters/:id/brief-versions'],
        ['POST', '/api/v1/characters/:id/art-projects'],
        ['GET', '/api/v1/art-projects/:id'],
        ['PATCH', '/api/v1/art-projects/:id'],
        ['DELETE', '/api/v1/art-projects/:id'],
        ['GET', '/api/v1/art-projects/:id/tree'],
        ['GET', '/api/v1/art-projects/tree'],
        ['POST', '/api/v1/assets'],
        ['GET', '/api/v1/assets/:id'],
        ['GET', '/api/v1/assets/:id/content'],
        ['GET', '/api/v1/providers'],
        ['GET', '/api/v1/providers/:id'],
        ['POST', '/api/v1/providers'],
        ['PATCH', '/api/v1/providers/:id'],
        ['POST', '/api/v1/providers/:id/test'],
        ['POST', '/api/v1/provider-models'],
        ['POST', '/api/v1/providers/:id/models/refresh'],
        ['GET', '/api/v1/jobs/:id'],
        ['GET', '/api/v1/jobs/:id/events'],
        ['POST', '/api/v1/jobs/:id/cancel'],
        ['POST', '/api/v1/art-projects/:id/prompt-inputs'],
        ['POST', '/api/v1/art-projects/:id/prompt-drafts'],
        ['PATCH', '/api/v1/art-projects/:id/prompt-drafts/:draftId'],
        ['POST', '/api/v1/art-projects/:id/prompt-drafts/:draftId/commit'],
        ['GET', '/api/v1/art-projects/:id/prompt'],
        ['GET', '/api/v1/art-projects/:id/prompt-versions'],
        ['GET', '/api/v1/art-projects/:id/prompt-versions/:versionId'],
        ['GET', '/api/v1/art-projects/:id/prompt-reverse-results'],
        ['GET', '/api/v1/prompt-reverse-results/:resultId'],
        ['POST', '/api/v1/prompt-reverse-results/:resultId/apply'],
        ['POST', '/api/v1/prompt-reverse-results/:resultId/discard'],
        ['GET', '/api/v1/prompt-sync-results/by-agent-run/:agentRunId'],
        ['GET', '/api/v1/prompt-suggestions/:suggestionId'],
        ['POST', '/api/v1/prompt-suggestions/:suggestionId/accept'],
        ['POST', '/api/v1/prompt-suggestions/:suggestionId/reject'],
        ['POST', '/api/v1/art-projects/:id/generations'],
        ['GET', '/api/v1/generations/:generationId'],
        ['GET', '/api/v1/art-projects/:id/art-versions'],
        ['GET', '/api/v1/art-projects/:id/art-versions/:versionId'],
        ['POST', '/api/v1/art-projects/:id/art-versions/manual'],
        ['POST', '/api/v1/generation-candidates/:candidateId/accept'],
        ['POST', '/api/v1/art-projects/:id/art-versions/:versionId/activate'],
        ['POST', '/api/v1/art-projects/:id/live2d-projects'],
        ['GET', '/api/v1/art-projects/:id/live2d-projects'],
        ['GET', '/api/v1/live2d-projects/:id'],
        ['GET', '/api/v1/live2d-projects/:id/versions'],
        ['POST', '/api/v1/live2d-projects/:id/versions'],
        ['PATCH', '/api/v1/live2d-projects/:id/active-version'],
        ['GET', '/api/v1/live2d-project-versions/:id'],
        ['GET', '/api/v1/live2d-project-versions/:id/documents'],
        ['PATCH', '/api/v1/live2d-project-versions/:id/stage'],
        ['GET', '/api/v1/live2d-documents/:id'],
        ['PATCH', '/api/v1/live2d-documents/:id'],
        ['POST', '/api/v1/live2d-documents/:id/undo'],
        ['POST', '/api/v1/live2d-documents/:id/redo'],
        ['GET', '/api/v1/live2d-documents/:id/operations'],
        ['POST', '/api/v1/live2d-documents/:id/edit-runs/:runId/accept'],
        ['POST', '/api/v1/live2d-documents/:id/edit-runs/:runId/reject'],
        ['POST', '/api/v1/live2d-project-versions/:id/preparation/audits'],
        ['GET', '/api/v1/live2d-project-versions/:id/preparation/audits'],
        ['GET', '/api/v1/live2d-project-versions/:id/preparation/audits/:auditId'],
        ['POST', '/api/v1/live2d-project-versions/:id/preparation/audits/:auditId/decisions'],
        ['POST', '/api/v1/live2d-project-versions/:id/preparation/ready'],
        ['POST', '/api/v1/live2d-documents/:id/preparation-plan-runs'],
        ['POST', '/api/v1/live2d-documents/:id/ready-art-runs'],
        ['POST', '/api/v1/live2d-documents/:id/ready-art-uploads'],
        ['POST', '/api/v1/live2d-documents/:id/preparation/prompt-proposals'],
        ['PUT', '/api/v1/live2d-documents/:id/preparation/board-prompt'],
        ['POST', '/api/v1/live2d-documents/:id/preparation/board-generations'],
        ['POST', '/api/v1/live2d-documents/:id/preparation/source-uploads'],
        ['GET', '/api/v1/live2d-documents/:id/edit-runs'],
        ['POST', '/api/v1/live2d-project-versions/:id/layers/psd'],
        ['POST', '/api/v1/live2d-project-versions/:id/layers/see-through-runs'],
        ['GET', '/api/v1/live2d-project-versions/:id/layers/candidates'],
        ['POST', '/api/v1/live2d-documents/:id/layer-agent-runs'],
        ['GET', '/api/v1/live2d-documents/:id/layer-agent-runs'],
        ['POST', '/api/v1/live2d-documents/:id/rig-agent-runs'],
        ['GET', '/api/v1/live2d-documents/:id/rig-agent-runs'],
        ['POST', '/api/v1/live2d-project-versions/:id/builds'],
        ['GET', '/api/v1/live2d-project-versions/:id/builds'],
        ['POST', '/api/v1/live2d-project-versions/:id/model-imports'],
        ['GET', '/api/v1/model-builds/:id'],
        ['GET', '/api/v1/model-builds/:id/preview'],
        ['POST', '/api/v1/model-builds/:id/stage-validation'],
        ['POST', '/api/v1/pet-model-imports'],
        ['POST', '/api/v1/pets/:id/launches'],
        ['GET', '/api/v1/pet-launches/:id'],
        ['POST', '/api/v1/pet-launches/:id/commit'],
        ['POST', '/api/v1/pet-launches/:id/fail'],
        ['GET', '/api/v1/pets'],
        ['GET', '/api/v1/pet-models/eligible'],
        ['POST', '/api/v1/pets'],
        ['GET', '/api/v1/pets/:id'],
        ['PATCH', '/api/v1/pets/:id'],
        ['DELETE', '/api/v1/pets/:id'],
        ['POST', '/api/v1/pets/:id/chat-runs'],
        ['GET', '/api/v1/pets/:id/memories'],
        ['PATCH', '/api/v1/pet-memories/:id'],
        ['DELETE', '/api/v1/pet-memories/:id'],
        ['GET', '/api/v1/pets/:id/tasks'],
        ['GET', '/api/v1/pets/:id/monitor-settings'],
        ['PATCH', '/api/v1/pets/:id/monitor-settings'],
        ['POST', '/api/v1/external-task-events'],
        ['POST', '/api/v1/live2d-project-versions/:id/handoff-ready'],
        ['POST', '/api/v1/prompt-versions/:versionId/forks'],
        ['POST', '/api/v1/art-versions/:versionId/forks'],
        ['PATCH', '/api/v1/art-projects/:id/fork-link'],
        ['POST', '/api/v1/characters/:id/backups'],
        ['GET', '/api/v1/characters/:id/backups'],
        ['GET', '/api/v1/backups/:backupId'],
        ['GET', '/api/v1/backups/:backupId/download'],
        ...assistantRoutes,
        ['POST', '/api/v1/agent-runs'],
        ['GET', '/api/v1/agent-runs/:id'],
        ['POST', '/api/v1/agent-runs/:id/interrupt'],
        ['POST', '/api/v1/agent-runs/:id/steer'],
        ['POST', '/api/v1/agent-runs/:id/inject-context'],
        ['POST', '/api/v1/agent-runs/:id/answers'],
        ['GET', '/api/v1/agent-runs/:id/events'],
        ['GET', '/api/v1/extensions/pet-resources'],
        ['PATCH', '/api/v1/extensions/tools/:id'],
        ['POST', '/api/v1/extensions/tool-imports/preview'],
        ['POST', '/api/v1/extensions/mcp-server-imports/preview'],
        ['POST', '/api/v1/extensions/skill-imports/preview'],
        ['GET', '/api/v1/agents'],
        ['POST', '/api/v1/external-agents/:id/detect'],
        ['GET', '/api/v1/system/permission-policies'],
        ['GET', '/api/v1/system/about']
      ]
      for (const [method, url] of routes) {
        expect(app.hasRoute({ method: method as 'GET', url }), `${method} ${url}`).toBe(true)
      }

      const auth = { authorization: 'Bearer test-token-0123456789' }
      const created = await app.inject({
        method: 'POST',
        url: '/api/v1/characters',
        headers: auth,
        payload: { title: '接线角色', summary: '生产容器装配测试' }
      })
      expect(created.statusCode).toBe(201)
      expect(created.json()).toMatchObject({ title: '接线角色' })

      const listed = await app.inject({
        method: 'GET',
        url: '/api/v1/characters',
        headers: auth
      })
      expect(listed.statusCode).toBe(200)
      expect(listed.json()).toMatchObject({ items: [{ title: '接线角色' }] })
    } finally {
      await services.jobs.stop()
      await app.close()
      fixture.db.close()
    }
  })
})
