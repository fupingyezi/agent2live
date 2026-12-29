import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createLive2DRigDocumentState, hashCanonical, type Live2DEditRunDto } from '@agent2live/contracts'
import {
  staticToolUI,
  defineTool,
  type AgentDefinition,
  type AgentRunRecord,
  type ToolHandle
} from '@agent2live/agent-runtime'
import { type SandboxBackend } from '../../../src/application/sandbox/backend'
import { createAgentRuntime, type AgentRuntimeBundle } from '../../../src/application/agent/adapter'
import {
  createLive2DHostDomain,
  type AgentDomainRegistration
} from '../../../src/domains/live2d/agent-domain'
import { hashLive2DDocumentState } from '../../../src/domains/live2d/state'
import { createTestApp, type TestApp } from '../../helpers/app'
import { validLayerDocumentState } from '../../helpers/layer-document-state'
import { seedLive2DM0, type Live2DM0Seed } from '../../helpers/seed-live2d-m0'

const PROJECT_CREATE_KEY = 'live2d-api-project-1'

const VERSION_B_KEY = 'live2d-api-version-b'

const PROPOSAL_DEFINITION_ID = 'live2d.test.proposal'

const PROPOSAL_DEFINITION_VERSION = '1.0.0'

const PROPOSAL_SCHEMA = 'live2d-test-proposal/1'

const PROPOSAL_TOOL_ID = 'live2d.test.emit'

/** 候选载荷与定义输出共用同一 schema：工作流最后一步的工具结果就是 proposal payload。 */
const PROPOSAL_PAYLOAD = z.object({ candidate: z.record(z.string(), z.unknown()) }).strict()

const TERMINAL_FAILURES: ReadonlySet<string> = new Set(['failed', 'cancelled', 'unknown_outcome'])

type InjectedResponse = Awaited<ReturnType<TestApp['app']['inject']>>

interface HttpProject {
  id: string
  artProjectId: string
  title: string
  activeVersionId: string | null
  createdAt: string
  updatedAt: string
  rowVersion: number
}

interface HttpVersion {
  id: string
  live2dProjectId: string
  parentVersionId: string | null
  sourceArtVersionId: string
  sourceArtVersionNumber: number
  versionNumber: number
  stage: string
  createdAt: string
  updatedAt: string
  rowVersion: number
}

interface HttpDocument {
  id: string
  live2dProjectVersionId: string
  kind: string
  state: Record<string, unknown>
  contentHash: string
  createdAt: string
  updatedAt: string
  rowVersion: number
}

interface HttpOperation {
  id: string
  documentId: string
  sequence: number
  source: 'manual' | 'ai'
  status: 'applied' | 'undone' | 'discarded'
  resultRowVersion: number
  createdAt: string
  undoneAt: string | null
}

interface ProblemJson {
  status: number
  error: { code: string; details: Record<string, unknown> }
}

function expectProblem(
  response: InjectedResponse,
  status: number,
  code: string,
  details: Record<string, unknown>
): void {
  expect(response.statusCode).toBe(status)
  expect(String(response.headers['content-type'])).toContain('application/problem+json')
  const problem = response.json<ProblemJson>()
  expect(problem.status).toBe(status)
  expect(problem.error.code).toBe(code)
  expect(problem.error.details).toEqual(details)
}

async function createProjectOverHttp(
  ctx: TestApp,
  artProjectId: string,
  idempotencyKey: string | null
): Promise<InjectedResponse> {
  return ctx.app.inject({
    method: 'POST',
    url: `/api/v1/art-projects/${artProjectId}/live2d-projects`,
    headers: {
      ...ctx.auth,
      ...(idempotencyKey === null ? {} : { 'idempotency-key': idempotencyKey })
    },
    payload: { title: '集成验收' }
  })
}

async function createVersionOverHttp(
  ctx: TestApp,
  projectId: string,
  input: {
    ifMatch: string | null
    idempotencyKey: string | null
    sourceArtVersionId: string
    allowDuplicateSource?: boolean
  }
): Promise<InjectedResponse> {
  return ctx.app.inject({
    method: 'POST',
    url: `/api/v1/live2d-projects/${projectId}/versions`,
    headers: {
      ...ctx.auth,
      ...(input.ifMatch === null ? {} : { 'if-match': input.ifMatch }),
      ...(input.idempotencyKey === null ? {} : { 'idempotency-key': input.idempotencyKey })
    },
    payload: {
      sourceArtVersionId: input.sourceArtVersionId,
      ...(input.allowDuplicateSource === undefined
        ? {}
        : { allowDuplicateSource: input.allowDuplicateSource })
    }
  })
}

async function readProject(ctx: TestApp, projectId: string): Promise<HttpProject> {
  const response = await ctx.app.inject({
    method: 'GET',
    url: `/api/v1/live2d-projects/${projectId}`,
    headers: ctx.auth
  })
  expect(response.statusCode).toBe(200)
  return response.json<HttpProject>()
}

async function readVersions(ctx: TestApp, projectId: string): Promise<HttpVersion[]> {
  const response = await ctx.app.inject({
    method: 'GET',
    url: `/api/v1/live2d-projects/${projectId}/versions`,
    headers: ctx.auth
  })
  expect(response.statusCode).toBe(200)
  return response.json<{ items: HttpVersion[] }>().items
}

async function readDocuments(ctx: TestApp, versionId: string): Promise<HttpDocument[]> {
  const response = await ctx.app.inject({
    method: 'GET',
    url: `/api/v1/live2d-project-versions/${versionId}/documents`,
    headers: ctx.auth
  })
  expect(response.statusCode).toBe(200)
  return response.json<{ items: HttpDocument[] }>().items
}

async function readDocument(ctx: TestApp, documentId: string): Promise<HttpDocument> {
  const response = await ctx.app.inject({
    method: 'GET',
    url: `/api/v1/live2d-documents/${documentId}`,
    headers: ctx.auth
  })
  expect(response.statusCode).toBe(200)
  return response.json<HttpDocument>()
}

async function readOperations(ctx: TestApp, documentId: string): Promise<HttpOperation[]> {
  const response = await ctx.app.inject({
    method: 'GET',
    url: `/api/v1/live2d-documents/${documentId}/operations`,
    headers: ctx.auth
  })
  expect(response.statusCode).toBe(200)
  return response.json<{ items: HttpOperation[] }>().items
}

async function patchDocumentOverHttp(
  ctx: TestApp,
  documentId: string,
  rowVersion: number,
  state: Record<string, unknown>
): Promise<InjectedResponse> {
  return ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/live2d-documents/${documentId}`,
    headers: { ...ctx.auth, 'if-match': `"${rowVersion}"` },
    payload: { state }
  })
}

function fakeSandbox(): SandboxBackend {
  return {
    async availability() {
      return {
        available: false,
        backend: 'unavailable',
        profileVersion: 'node22-typescript/1',
        reason: 'test host'
      }
    },
    async run() {
      return {
        ok: false,
        code: 'SANDBOX_UNAVAILABLE',
        detail: 'test host',
        durationMs: 0,
        exitCode: null,
        signal: null
      }
    }
  }
}

function proposalDefinition(): AgentDefinition {
  return {
    id: PROPOSAL_DEFINITION_ID,
    version: PROPOSAL_DEFINITION_VERSION,
    kind: 'workflow',
    systemPrompt: 'produce a preparation candidate from the frozen document snapshot',
    allowedTools: [PROPOSAL_TOOL_ID],
    outputSchema: PROPOSAL_PAYLOAD,
    proposalSchema: PROPOSAL_SCHEMA,
    ambiguityHandling: 'fail_with_questions',
    projection: null,
    limits: {},
    toolWorkflow: [
      {
        toolId: PROPOSAL_TOOL_ID,
        inputFromSnapshot: (snapshot) => ({ documentId: (snapshot as { documentId: string }).documentId })
      }
    ]
  }
}

function proposalTool(): ToolHandle {
  return defineTool({
    id: PROPOSAL_TOOL_ID,
    ui: staticToolUI('other', '测试工具'),
    version: PROPOSAL_DEFINITION_VERSION,
    description: 'returns a deterministic preparation candidate for the requested document',
    inputSchema: z.object({ documentId: z.string().min(1) }).strict(),
    outputSchema: PROPOSAL_PAYLOAD,
    sideEffect: 'none',
    approval: 'never',
    timeoutMs: 5_000,
    maxOutputBytes: 8_192,
    concurrency: 'safe',
    execute: async (input) => ({
      candidate: {
        preparation: { schemaVersion: 'preparation/1', sourceDocumentId: input.documentId },
        acceptance: { passed: true }
      }
    })
  })
}

/** 领域定义与内建工具注册到同一 Harness，但使用应用自己的数据库与数据目录。 */
function createProposalRuntime(ctx: TestApp): AgentRuntimeBundle {
  const domain: AgentDomainRegistration = {
    ...createLive2DHostDomain({ documents: ctx.services.live2dDocuments }),
    definitions: [proposalDefinition()],
    tools: [proposalTool()]
  }
  return createAgentRuntime({
    db: ctx.db,
    dataDir: ctx.dataDir,
    services: {
      providerRegistry: ctx.services.providerRegistry,
      providerConnections: ctx.services.providerConnections,
      providerInvocations: ctx.services.providerInvocations,
      assets: ctx.services.assets
    },
    clock: ctx.clock,
    sandbox: fakeSandbox(),
    domains: [domain]
  })
}

async function runComposedProposal(
  bundle: AgentRuntimeBundle,
  input: { documentId: string; projectVersionId: string; idempotencyKey: string }
): Promise<AgentRunRecord> {
  const run = await bundle.harness.createRun({
    definitionId: PROPOSAL_DEFINITION_ID,
    definitionVersion: PROPOSAL_DEFINITION_VERSION,
    scope: { kind: 'live2dDocument', id: input.documentId },
    context: {
      projectVersionId: input.projectVersionId,
      documentId: input.documentId,
      documentKind: 'preparation'
    },
    provider: null,
    idempotencyKey: input.idempotencyKey
  })
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const current = await bundle.harness.getRun(run.id)
    if (current !== null && current.status === 'completed') return current
    if (current !== null && TERMINAL_FAILURES.has(current.status)) {
      throw new Error(`proposal run ${run.id} settled as ${current.status}: ${current.errorCode ?? 'none'}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
  throw new Error(`proposal run ${run.id} did not complete within 5000ms`)
}

async function recordProposalCandidate(ctx: TestApp, run: AgentRunRecord): Promise<Live2DEditRunDto> {
  if (run.output === null || run.output.kind !== 'proposal') {
    throw new Error(`run ${run.id} did not finish with a proposal output`)
  }
  const payload = PROPOSAL_PAYLOAD.parse(run.output.payload)
  const document = ctx.services.live2dDocuments.get(run.scope.id)
  return ctx.services.live2dEditRuns.recordCandidate({
    agentRunId: run.id,
    documentId: document.id,
    definitionId: PROPOSAL_DEFINITION_ID,
    definitionVersion: PROPOSAL_DEFINITION_VERSION,
    baseRowVersion: document.rowVersion,
    baseContentHash: document.contentHash,
    intent: '由统一 Harness 生成准备文档候选',
    operationSource: 'ai',
    proposalSchema: PROPOSAL_SCHEMA,
    proposalHash: hashCanonical(run.output.payload),
    context: { selection: ['preparation'] },
    candidateState: payload.candidate,
    beforeAssetIds: [],
    afterAssetIds: [],
    evidence: { definitionId: PROPOSAL_DEFINITION_ID }
  })
}

describe('live2d M0 API integration', () => {
  let ctx: TestApp
  let seed: Live2DM0Seed

  beforeEach(async () => {
    ctx = await createTestApp()
    seed = await seedLive2DM0(ctx)
  })

  afterEach(async () => {
    await ctx.close()
  })

  it('creates a project from the active ArtVersion with one version and three empty documents', async () => {
    const created = await createProjectOverHttp(ctx, seed.primaryProjectId, PROJECT_CREATE_KEY)
    expect(created.statusCode).toBe(201)
    expect(String(created.headers['content-type'])).toContain('application/json')
    const project = created.json<HttpProject>()
    expect(created.headers.location).toBe(`/api/v1/live2d-projects/${project.id}`)
    expect(created.headers.etag).toBe(`"${project.rowVersion}"`)
    expect(project).toMatchObject({
      artProjectId: seed.primaryProjectId,
      title: '集成验收',
      rowVersion: 2
    })
    expect(Number.isNaN(Date.parse(project.createdAt))).toBe(false)
    expect(project.activeVersionId).not.toBeNull()

    const versions = await readVersions(ctx, project.id)
    expect(versions).toHaveLength(1)
    const version = versions[0]
    if (version === undefined) throw new Error('project version was not created')
    expect(version).toMatchObject({
      live2dProjectId: project.id,
      parentVersionId: null,
      sourceArtVersionId: seed.primaryArtVersionIds[1],
      sourceArtVersionNumber: 2,
      versionNumber: 1,
      stage: 'preparation',
      rowVersion: 1
    })
    expect(version.id).toBe(project.activeVersionId)
    expect(Number.isNaN(Date.parse(version.createdAt))).toBe(false)

    const documents = await readDocuments(ctx, version.id)
    expect(documents.map((document) => document.kind)).toEqual(['preparation', 'layers', 'rig'])
    expect(new Set(documents.map((document) => document.id)).size).toBe(3)
    for (const document of documents) {
      const state = document.kind === 'rig' ? createLive2DRigDocumentState() : {}
      expect(document).toMatchObject({
        live2dProjectVersionId: version.id,
        state,
        contentHash: hashLive2DDocumentState(state),
        rowVersion: 1
      })
      expect(Number.isNaN(Date.parse(document.createdAt))).toBe(false)
      expect(Number.isNaN(Date.parse(document.updatedAt))).toBe(false)
    }
  })

  it('patches the three documents and moves one through undo and redo', async () => {
    const preparation = await readDocument(ctx, seed.documentIds.preparation)
    const preparationState = { acceptance: { passed: true }, palette: ['skin'] }
    const patchedPreparation = await patchDocumentOverHttp(
      ctx,
      preparation.id,
      preparation.rowVersion,
      preparationState
    )
    expect(patchedPreparation.statusCode).toBe(200)
    expect(patchedPreparation.headers.etag).toBe('"2"')
    expect(patchedPreparation.json<HttpDocument>()).toMatchObject({
      state: preparationState,
      contentHash: hashLive2DDocumentState(preparationState),
      rowVersion: 2
    })

    const layers = await readDocument(ctx, seed.documentIds.layers)
    const layerState = validLayerDocumentState()
    const patchedLayers = await patchDocumentOverHttp(ctx, layers.id, layers.rowVersion, layerState)
    expect(patchedLayers.statusCode).toBe(200)
    expect(patchedLayers.json<HttpDocument>()).toMatchObject({
      state: layerState,
      contentHash: hashLive2DDocumentState(layerState),
      rowVersion: 2
    })

    const invalidatedRig = await readDocument(ctx, seed.documentIds.rig)
    expect(invalidatedRig).toMatchObject({
      rowVersion: 2,
      state: {
        ...createLive2DRigDocumentState(),
        needsRebind: true,
        sourceLayerContentHash: null
      }
    })
    const rigState = {
      schema: 'live2d-rig-document/1',
      sourceLayerContentHash: hashLive2DDocumentState(layerState),
      needsRebind: true,
      binderStateAssetId: null,
      parameters: [{ id: 'ParamAngleX', min: -30, max: 30, defaultValue: 0 }],
      parts: [],
      deformers: [],
      physics: null,
      validation: { passed: true, blockers: [], warnings: [] }
    }
    const patchedRig = await patchDocumentOverHttp(
      ctx,
      invalidatedRig.id,
      invalidatedRig.rowVersion,
      rigState
    )
    expect(patchedRig.statusCode).toBe(200)
    expect(patchedRig.json<HttpDocument>()).toMatchObject({
      state: rigState,
      contentHash: hashLive2DDocumentState(rigState),
      rowVersion: 3
    })

    const undone = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/live2d-documents/${preparation.id}/undo`,
      headers: { ...ctx.auth, 'if-match': '"2"' }
    })
    expect(undone.statusCode).toBe(200)
    expect(undone.headers.etag).toBe('"3"')
    expect(undone.json<HttpDocument>()).toMatchObject({
      state: {},
      contentHash: hashLive2DDocumentState({}),
      rowVersion: 3
    })
    const operationsAfterUndo = await readOperations(ctx, preparation.id)
    expect(operationsAfterUndo).toHaveLength(1)
    expect(operationsAfterUndo[0]).toMatchObject({
      documentId: preparation.id,
      sequence: 1,
      source: 'manual',
      status: 'undone',
      resultRowVersion: 2
    })
    expect(operationsAfterUndo[0]?.undoneAt).not.toBeNull()

    const redone = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/live2d-documents/${preparation.id}/redo`,
      headers: { ...ctx.auth, 'if-match': '"3"' }
    })
    expect(redone.statusCode).toBe(200)
    expect(redone.headers.etag).toBe('"4"')
    expect(redone.json<HttpDocument>()).toMatchObject({
      state: preparationState,
      contentHash: hashLive2DDocumentState(preparationState),
      rowVersion: 4
    })
    const operationsAfterRedo = await readOperations(ctx, preparation.id)
    expect(operationsAfterRedo).toHaveLength(1)
    expect(operationsAfterRedo[0]).toMatchObject({
      sequence: 1,
      source: 'manual',
      status: 'applied',
      resultRowVersion: 2,
      undoneAt: null
    })

    for (const documentId of [preparation.id, layers.id, invalidatedRig.id]) {
      const operations = await readOperations(ctx, documentId)
      expect(operations).toHaveLength(1)
      expect(operations[0]).toMatchObject({ source: 'manual', status: 'applied' })
    }
  })

  it('returns document state JSON unchanged so its hash can be recomputed', async () => {
    const preparation = await readDocument(ctx, seed.documentIds.preparation)
    const state = { createdAt: 1_700_000_000_000, nested: { updatedAt: 42 } }
    const patched = await patchDocumentOverHttp(ctx, preparation.id, preparation.rowVersion, state)
    expect(patched.statusCode).toBe(200)
    const patchedBody = patched.json<HttpDocument>()
    expect(patchedBody.state).toEqual(state)
    expect(patchedBody.contentHash).toBe(hashLive2DDocumentState(state))

    const fetched = await readDocument(ctx, preparation.id)
    expect(fetched.state).toEqual(state)
    expect(typeof (fetched.state.createdAt as unknown)).toBe('number')
    expect(typeof ((fetched.state.nested as Record<string, unknown>).updatedAt as unknown)).toBe('number')
    expect(hashLive2DDocumentState(fetched.state)).toBe(fetched.contentHash)
  })

  it('refuses a duplicate source and creates the next version only after an explicit choice', async () => {
    const project = await readProject(ctx, seed.live2dProjectId)
    const duplicate = await createVersionOverHttp(ctx, project.id, {
      ifMatch: `"${project.rowVersion}"`,
      idempotencyKey: 'live2d-api-version-duplicate',
      sourceArtVersionId: seed.primaryArtVersionIds[1]
    })
    expectProblem(duplicate, 409, 'LIVE2D_VERSION_ALREADY_EXISTS', {
      sourceArtVersionId: seed.primaryArtVersionIds[1],
      existingVersionId: seed.live2dProjectVersionId
    })

    const created = await createVersionOverHttp(ctx, project.id, {
      ifMatch: `"${project.rowVersion}"`,
      idempotencyKey: VERSION_B_KEY,
      sourceArtVersionId: seed.primaryArtVersionIds[0]
    })
    expect(created.statusCode).toBe(201)
    const versionB = created.json<HttpVersion>()
    expect(created.headers.location).toBe(`/api/v1/live2d-project-versions/${versionB.id}`)
    expect(created.headers.etag).toBe(`"${versionB.rowVersion}"`)
    expect(created.headers['x-live2d-project-row-version']).toBe(`${project.rowVersion + 1}`)
    expect(versionB).toMatchObject({
      live2dProjectId: project.id,
      parentVersionId: seed.live2dProjectVersionId,
      sourceArtVersionId: seed.primaryArtVersionIds[0],
      sourceArtVersionNumber: 1,
      versionNumber: 2,
      stage: 'preparation',
      rowVersion: 1
    })

    const after = await readProject(ctx, project.id)
    expect(after.activeVersionId).toBe(versionB.id)
    expect(after.rowVersion).toBe(project.rowVersion + 1)

    const versions = await readVersions(ctx, project.id)
    expect(versions.map((version) => version.versionNumber)).toEqual([2, 1])
    expect(versions.map((version) => version.id)).toEqual([versionB.id, seed.live2dProjectVersionId])
  })

  it('opens the historical version without moving documents across versions', async () => {
    const preparation = await readDocument(ctx, seed.documentIds.preparation)
    const patched = await patchDocumentOverHttp(ctx, preparation.id, preparation.rowVersion, {
      revision: 2
    })
    expect(patched.statusCode).toBe(200)
    const versionADocuments = await readDocuments(ctx, seed.live2dProjectVersionId)

    const project = await readProject(ctx, seed.live2dProjectId)
    const created = await createVersionOverHttp(ctx, project.id, {
      ifMatch: `"${project.rowVersion}"`,
      idempotencyKey: VERSION_B_KEY,
      sourceArtVersionId: seed.primaryArtVersionIds[0]
    })
    expect(created.statusCode).toBe(201)
    const versionB = created.json<HttpVersion>()
    const afterCreate = await readProject(ctx, project.id)
    expect(afterCreate.activeVersionId).toBe(versionB.id)

    const opened = await ctx.app.inject({
      method: 'PATCH',
      url: `/api/v1/live2d-projects/${project.id}/active-version`,
      headers: { ...ctx.auth, 'if-match': `"${afterCreate.rowVersion}"` },
      payload: { versionId: seed.live2dProjectVersionId }
    })
    expect(opened.statusCode).toBe(200)
    expect(opened.headers.etag).toBe(`"${afterCreate.rowVersion + 1}"`)
    expect(opened.json<HttpProject>().activeVersionId).toBe(seed.live2dProjectVersionId)

    expect(await readDocuments(ctx, seed.live2dProjectVersionId)).toEqual(versionADocuments)
    const versionBDocuments = await readDocuments(ctx, versionB.id)
    expect(versionBDocuments.map((document) => document.kind)).toEqual(['preparation', 'layers', 'rig'])
    for (const document of versionBDocuments) {
      expect(document.live2dProjectVersionId).toBe(versionB.id)
    }
    const versionAIds = new Set(versionADocuments.map((document) => document.id))
    expect(versionBDocuments.some((document) => versionAIds.has(document.id))).toBe(false)
  })

  it('rejects accepting a version B candidate through a version A document', async () => {
    const project = await readProject(ctx, seed.live2dProjectId)
    const created = await createVersionOverHttp(ctx, project.id, {
      ifMatch: `"${project.rowVersion}"`,
      idempotencyKey: VERSION_B_KEY,
      sourceArtVersionId: seed.primaryArtVersionIds[0]
    })
    expect(created.statusCode).toBe(201)
    const versionB = created.json<HttpVersion>()
    const versionBPreparation = (await readDocuments(ctx, versionB.id)).find(
      (document) => document.kind === 'preparation'
    )
    if (versionBPreparation === undefined) throw new Error('version B preparation document is missing')
    const versionAPreparation = await readDocument(ctx, seed.documentIds.preparation)

    const bundle = createProposalRuntime(ctx)
    try {
      const run = await runComposedProposal(bundle, {
        documentId: versionBPreparation.id,
        projectVersionId: versionB.id,
        idempotencyKey: 'live2d-api-cross-version-run'
      })
      expect(run.baseHashes.live2dDocument).toBe(versionBPreparation.contentHash)
      const candidate = await recordProposalCandidate(ctx, run)
      expect(candidate.status).toBe('preview_ready')

      const response = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/live2d-documents/${versionAPreparation.id}/edit-runs/${candidate.id}/accept`,
        headers: { ...ctx.auth, 'if-match': `"${versionAPreparation.rowVersion}"` }
      })
      expectProblem(response, 409, 'LIVE2D_VERSION_MISMATCH', {
        expectedProjectVersionId: seed.live2dProjectVersionId,
        actualProjectVersionId: versionB.id
      })
      expect(await readDocument(ctx, versionAPreparation.id)).toEqual(versionAPreparation)
      expect(await readDocument(ctx, versionBPreparation.id)).toEqual(versionBPreparation)
      expect(await readOperations(ctx, versionAPreparation.id)).toEqual([])
      expect(await readOperations(ctx, versionBPreparation.id)).toEqual([])
    } finally {
      await bundle.harness.close()
    }
  })

  it('turns a composed harness proposal into one accepted ai edit and undoes it', async () => {
    const preparation = await readDocument(ctx, seed.documentIds.preparation)
    const baseState = { acceptance: { passed: true } }
    const patched = await patchDocumentOverHttp(ctx, preparation.id, preparation.rowVersion, baseState)
    expect(patched.statusCode).toBe(200)
    const baseDocument = patched.json<HttpDocument>()

    const bundle = createProposalRuntime(ctx)
    try {
      const run = await runComposedProposal(bundle, {
        documentId: baseDocument.id,
        projectVersionId: seed.live2dProjectVersionId,
        idempotencyKey: 'live2d-api-harness-run'
      })
      expect(run.status).toBe('completed')
      expect(run.definitionId).toBe(PROPOSAL_DEFINITION_ID)
      expect(run.definitionVersion).toBe(PROPOSAL_DEFINITION_VERSION)
      expect(run.scope).toEqual({ kind: 'live2dDocument', id: baseDocument.id })
      expect(run.baseHashes).toEqual({ live2dDocument: baseDocument.contentHash })
      if (run.output === null || run.output.kind !== 'proposal') {
        throw new Error('harness run did not produce a proposal output')
      }
      expect(run.output.proposalSchema).toBe(PROPOSAL_SCHEMA)
      expect(hashCanonical(run.output.payload)).toBe(run.output.proposalHash)
      const payload = PROPOSAL_PAYLOAD.parse(run.output.payload)

      const candidate = await recordProposalCandidate(ctx, run)
      expect(candidate).toMatchObject({
        agentRunId: run.id,
        documentId: baseDocument.id,
        operationSource: 'ai',
        status: 'preview_ready',
        proposalSchema: PROPOSAL_SCHEMA,
        proposalHash: run.output.proposalHash,
        baseRowVersion: baseDocument.rowVersion,
        baseContentHash: baseDocument.contentHash,
        candidateState: payload.candidate,
        beforeAssetIds: [],
        afterAssetIds: []
      })

      const accepted = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/live2d-documents/${baseDocument.id}/edit-runs/${candidate.id}/accept`,
        headers: { ...ctx.auth, 'if-match': `"${baseDocument.rowVersion}"` }
      })
      expect(accepted.statusCode).toBe(200)
      expect(accepted.headers.etag).toBe(`"${baseDocument.rowVersion + 1}"`)
      const acceptedDocument = accepted.json<HttpDocument>()
      expect(acceptedDocument.state).toEqual(payload.candidate)
      expect(acceptedDocument.contentHash).toBe(hashLive2DDocumentState(payload.candidate))
      expect(acceptedDocument.rowVersion).toBe(baseDocument.rowVersion + 1)

      const operations = await readOperations(ctx, baseDocument.id)
      const aiOperations = operations.filter((operation) => operation.source === 'ai')
      expect(aiOperations).toHaveLength(1)
      expect(aiOperations[0]).toMatchObject({
        documentId: baseDocument.id,
        source: 'ai',
        status: 'applied',
        resultRowVersion: baseDocument.rowVersion + 1,
        undoneAt: null
      })
      expect(
        ctx.db
          .prepare(
            "select count(*) as count from live2d_edit_operations where document_id = ? and source = 'ai'"
          )
          .get(baseDocument.id)
      ).toEqual({ count: 1 })

      const undone = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/live2d-documents/${baseDocument.id}/undo`,
        headers: { ...ctx.auth, 'if-match': `"${acceptedDocument.rowVersion}"` }
      })
      expect(undone.statusCode).toBe(200)
      expect(undone.headers.etag).toBe(`"${acceptedDocument.rowVersion + 1}"`)
      expect(undone.json<HttpDocument>()).toMatchObject({
        state: baseState,
        contentHash: baseDocument.contentHash,
        rowVersion: acceptedDocument.rowVersion + 1
      })
      const aiOperationsAfterUndo = (await readOperations(ctx, baseDocument.id)).filter(
        (operation) => operation.source === 'ai'
      )
      expect(aiOperationsAfterUndo).toHaveLength(1)
      expect(aiOperationsAfterUndo[0]).toMatchObject({
        source: 'ai',
        status: 'undone',
        resultRowVersion: baseDocument.rowVersion + 1
      })
      expect(aiOperationsAfterUndo[0]?.undoneAt).not.toBeNull()
    } finally {
      await bundle.harness.close()
    }
  })

  it('enforces ETag, If-Match, idempotency keys and strict problem details', async () => {
    const projectResponse = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/live2d-projects/${seed.live2dProjectId}`,
      headers: ctx.auth
    })
    expect(projectResponse.statusCode).toBe(200)
    expect(projectResponse.headers.etag).toBe(`"${seed.live2dProjectRowVersion}"`)

    const versionResponse = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/live2d-project-versions/${seed.live2dProjectVersionId}`,
      headers: ctx.auth
    })
    expect(versionResponse.statusCode).toBe(200)
    expect(versionResponse.headers.etag).toBe('"1"')

    const documentResponse = await ctx.app.inject({
      method: 'GET',
      url: `/api/v1/live2d-documents/${seed.documentIds.preparation}`,
      headers: ctx.auth
    })
    expect(documentResponse.statusCode).toBe(200)
    expect(documentResponse.headers.etag).toBe('"1"')

    const documentUrl = `/api/v1/live2d-documents/${seed.documentIds.preparation}`
    const missingPatchMatch = await ctx.app.inject({
      method: 'PATCH',
      url: documentUrl,
      headers: ctx.auth,
      payload: { state: { value: 1 } }
    })
    expectProblem(missingPatchMatch, 428, 'PRECONDITION_REQUIRED', { header: 'If-Match' })
    expectProblem(
      await ctx.app.inject({ method: 'POST', url: `${documentUrl}/undo`, headers: ctx.auth }),
      428,
      'PRECONDITION_REQUIRED',
      { header: 'If-Match' }
    )
    expectProblem(
      await ctx.app.inject({ method: 'POST', url: `${documentUrl}/redo`, headers: ctx.auth }),
      428,
      'PRECONDITION_REQUIRED',
      { header: 'If-Match' }
    )

    const missingProjectKey = await createProjectOverHttp(ctx, seed.primaryProjectId, null)
    expectProblem(missingProjectKey, 428, 'IDEMPOTENCY_KEY_REQUIRED', {})
    const missingVersionKey = await createVersionOverHttp(ctx, seed.live2dProjectId, {
      ifMatch: `"${seed.live2dProjectRowVersion}"`,
      idempotencyKey: null,
      sourceArtVersionId: seed.primaryArtVersionIds[0]
    })
    expectProblem(missingVersionKey, 428, 'IDEMPOTENCY_KEY_REQUIRED', {})

    const invalidState = await ctx.app.inject({
      method: 'PATCH',
      url: documentUrl,
      headers: { ...ctx.auth, 'if-match': '"1"' },
      payload: { state: [] }
    })
    expect(invalidState.statusCode).toBe(400)
    expect(String(invalidState.headers['content-type'])).toContain('application/problem+json')
    const invalidBody = invalidState.json<ProblemJson>()
    expect(invalidBody.status).toBe(400)
    expect(invalidBody.error.code).toBe('REQUEST_INVALID')
    expect(Array.isArray(invalidBody.error.details.issues)).toBe(true)

    const stalePatch = await ctx.app.inject({
      method: 'PATCH',
      url: documentUrl,
      headers: { ...ctx.auth, 'if-match': '"9"' },
      payload: { state: { value: 1 } }
    })
    expectProblem(stalePatch, 409, 'ROW_VERSION_CONFLICT', { expected: 9, actual: 1 })
    expect(await readDocument(ctx, seed.documentIds.preparation)).toMatchObject({ state: {}, rowVersion: 1 })
    expect(await readVersions(ctx, seed.live2dProjectId)).toHaveLength(1)
  })
})
