import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Socket } from 'node:net'
import { describe, expect, it } from 'vitest'
import {
  hashCanonical,
  isTerminalRunStatus,
  LIVE2D_LAYER_AGENT_PROPOSAL_SCHEMA,
  live2dLayerDocumentStateSchema,
  newId,
  sha256Hex,
  type PsdAssetDto,
  type StartLive2DSeeThroughRunInput
} from '@agent2live/contracts'
import {
  LIVE2D_LAYERS_DECOMPOSE_ID,
  LIVE2D_LAYERS_DECOMPOSE_PROPOSAL_SCHEMA,
  LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
  LIVE2D_LAYERS_IMPORT_PSD_ID,
  LIVE2D_LAYERS_IMPORT_PSD_PROPOSAL_SCHEMA
} from '../../../src/domains/live2d/layers/agent-definitions'
import { AppError } from '../../../src/platform/errors'
import {
  createLayerDocumentCandidate,
  layerCandidatePsdFromAsset
} from '../../../src/domains/live2d/layers/layer-document'
import { parsePsdBytes } from '../../../src/domains/live2d/layers/psd-parser'
import { readLimitedResponseBytes } from '../../../src/domains/live2d/layers/see-through-download'
import { sameOrigin } from '../../../src/domains/live2d/layers/see-through-hf'
import {
  createSeeThroughProvider,
  normalizeHfSpaceUrl,
  resolveSeeThroughProviderConfig,
  seeThroughProviderConfigFromEnv,
  type SeeThroughProvider,
  type SeeThroughProviderConfig,
  type SeeThroughRemoteProviderMode
} from '../../../src/domains/live2d/layers/see-through-provider'
import type { RequestIds } from '../../../src/platform/services/request-ids'
import type { SecretResolver } from '../../../src/platform/services/secret-resolver'
import { createTestApp, type TestApp } from '../../helpers/app'
import { png } from '../../helpers/files'
import { PSD_FIXTURE_HEIGHT, PSD_FIXTURE_WIDTH, fixturePsdBytes } from '../../helpers/live2d-psd-fixture'
import { seedLive2DM0, type Live2DM0Seed } from '../../helpers/seed-live2d-m0'

const IDS: RequestIds = { requestId: 'live2d-see-through-test', traceId: 'live2d-see-through-test' }

const WORKER_VERSION = 'worker-1.4.2'

const HF_SPACE_ID = '24yearsold/see-through-demo'

const HF_REVISION = 'rev-42'

interface ProblemJson {
  error: { code: string; details: Record<string, unknown> }
}

interface StartResult {
  agentRunId: string
}

interface FakeServer {
  url: string
  close(): Promise<void>
}

async function readBody(stream: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of stream) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks)
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}

function startHttp(
  handler: (request: IncomingMessage, response: ServerResponse) => Promise<void> | void
): Promise<FakeServer> {
  const server: Server = createServer((request, response) => {
    void Promise.resolve(handler(request, response)).catch(() => {
      response.statusCode = 500
      response.end()
    })
  })
  const sockets = new Set<Socket>()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: async () => {
          for (const socket of sockets) socket.destroy()
          await new Promise<void>((done) => server.close(() => done()))
        }
      })
    })
  })
}

interface WorkerLog {
  health: number
  uploads: Array<{ sha256: string | undefined; contentType: string | undefined }>
  jobs: Array<Record<string, unknown>>
  downloads: number
}

interface WorkerScript {
  omitChecksum?: boolean
}

/** v1 worker：上传按内容寻址，任务先排队一次再成功，结果字节默认带 checksum 头。 */
function startWorkerServer(psd: Buffer, script: WorkerScript = {}): Promise<FakeServer & { log: WorkerLog }> {
  const log: WorkerLog = { health: 0, uploads: [], jobs: [], downloads: 0 }
  const psdSha = sha256Hex(psd)
  let requestId = ''
  let jobStatus: 'queued' | 'succeeded' = 'queued'
  const shell = (status: string, result: unknown) => ({
    protocolVersion: 1,
    id: 'job_1',
    requestId,
    status,
    createdAt: '2026-11-28T00:00:00.000Z',
    updatedAt: '2026-11-28T00:00:01.000Z',
    result,
    error: null
  })
  const result = {
    psd: { sha256: psdSha, byteSize: psd.length, downloadPath: '/v1/jobs/job_1/result' },
    width: PSD_FIXTURE_WIDTH,
    height: PSD_FIXTURE_HEIGHT,
    metrics: {
      elapsedMs: 5,
      peakVramMiB: 1024,
      missingRequiredRoles: [],
      composite: { alphaIou: 1, deltaE2000P95: 1 },
      manualInterventionCount: 0
    },
    layers: [{ name: 'body', role: 'body', bbox: [0, 0, 10, 10], visible: true }]
  }
  return startHttp(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    if (request.method === 'GET' && url.pathname === '/v1/health') {
      log.health += 1
      sendJson(response, 200, {
        ok: true,
        protocolVersion: 1,
        workerVersion: WORKER_VERSION,
        gpu: null,
        models: { seeThrough: 'seethrough-v0.0.2' }
      })
      return
    }
    if (request.method === 'POST' && url.pathname === '/v1/uploads') {
      const bytes = await readBody(request)
      log.uploads.push({
        sha256: request.headers['x-content-sha256'] as string | undefined,
        contentType: request.headers['content-type']
      })
      sendJson(response, 200, {
        uploadId: 'upload_1',
        sha256: sha256Hex(bytes),
        byteSize: bytes.length,
        contentType: request.headers['content-type']
      })
      return
    }
    if (request.method === 'POST' && url.pathname === '/v1/jobs') {
      const body = JSON.parse((await readBody(request)).toString('utf8')) as Record<string, unknown>
      log.jobs.push(body)
      requestId = String(body.requestId)
      sendJson(response, 200, shell('queued', null))
      return
    }
    if (request.method === 'GET' && url.pathname === '/v1/jobs/job_1') {
      jobStatus = 'succeeded'
      sendJson(response, 200, shell(jobStatus, result))
      return
    }
    if (request.method === 'GET' && url.pathname === '/v1/jobs/job_1/result') {
      log.downloads += 1
      response.writeHead(200, {
        'content-type': 'application/octet-stream',
        ...(script.omitChecksum === true ? {} : { 'x-content-sha256': psdSha })
      })
      response.end(psd)
      return
    }
    response.statusCode = 404
    response.end()
  }).then((started) => ({ ...started, log }))
}

interface HfLog {
  info: number
  uploads: number
  queueCalls: number
  streams: number
  downloads: number
  queueBodies: unknown[]
}

interface HfScript {
  infoParameters?: string[]
  stream: string
  hang?: boolean
  psd?: Buffer
}

/** 脚本化 Gradio Space：info、上传、queue 与 SSE 各自计数，便于断言没有第二次排队。 */
function startHfServer(script: HfScript): Promise<FakeServer & { log: HfLog }> {
  const log: HfLog = { info: 0, uploads: 0, queueCalls: 0, streams: 0, downloads: 0, queueBodies: [] }
  const parameters = (script.infoParameters ?? ['image', 'resolution', 'seed', 'tblr_split']).map(
    (parameterName) => ({ parameter_name: parameterName })
  )
  return startHttp(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost')
    if (request.method === 'GET' && url.pathname === '/gradio_api/info') {
      log.info += 1
      sendJson(response, 200, {
        named_endpoints: { '/inference': { parameters } }
      })
      return
    }
    if (request.method === 'POST' && url.pathname === '/gradio_api/upload') {
      await readBody(request)
      log.uploads += 1
      sendJson(response, 200, ['/tmp/input.png'])
      return
    }
    if (request.method === 'POST' && url.pathname === '/gradio_api/call/inference') {
      log.queueBodies.push(JSON.parse((await readBody(request)).toString('utf8')))
      log.queueCalls += 1
      sendJson(response, 200, { event_id: `evt_${log.queueCalls}` })
      return
    }
    if (request.method === 'GET' && url.pathname === '/gradio_api/call/inference/evt_1') {
      log.streams += 1
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      response.write(script.stream)
      if (script.hang !== true) response.end()
      return
    }
    if (request.method === 'GET' && url.pathname.startsWith('/gradio_api/file=')) {
      log.downloads += 1
      response.writeHead(200, { 'content-type': 'application/octet-stream' })
      response.end(script.psd ?? fixturePsdBytes())
      return
    }
    response.statusCode = 404
    response.end()
  }).then((started) => ({ ...started, log }))
}

function sseComplete(path: string): string {
  return `event: complete\ndata: [{"path":"${path}","orig_name":"layers.psd"}]\n\n`
}

async function waitFor<T>(read: () => T | null | Promise<T | null>, timeoutMs = 8_000): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = await read()
    if (value !== null) return value
    if (Date.now() - started > timeoutMs) throw new Error('condition was not met')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

interface TestSeeThroughOptions {
  factory?: (
    mode: SeeThroughRemoteProviderMode,
    config?: SeeThroughProviderConfig
  ) => SeeThroughProvider | Promise<SeeThroughProvider>
  config?: SeeThroughProviderConfig
  modes?: SeeThroughRemoteProviderMode[]
  secrets?: SecretResolver
}

async function fixture(seeThrough?: TestSeeThroughOptions): Promise<{ ctx: TestApp; seed: Live2DM0Seed }> {
  const ctx = await createTestApp({
    psdParse: async ({ bytes, limits }) => parsePsdBytes({ bytes, limits }),
    ...(seeThrough?.secrets === undefined ? {} : { secrets: seeThrough.secrets }),
    ...(seeThrough === undefined ? {} : { seeThrough })
  })
  await ctx.services.permissions.update({ capability: 'network', decision: 'allow', options: {} }, 1)
  const seed = await seedLive2DM0(ctx)
  return { ctx, seed }
}

async function uploadArt(
  ctx: TestApp,
  color: { r: number; g: number; b: number }
): Promise<{ assetId: string; bytes: Buffer }> {
  const bytes = await png(320, 480, color)
  const uploaded = await ctx.services.assets.ingestUpload({
    bytes,
    declaredMime: 'image/png',
    originalName: 'layer-ready.png',
    requestId: IDS.requestId,
    traceId: IDS.traceId
  })
  return { assetId: uploaded.asset.id, bytes }
}

function applyPreparationState(ctx: TestApp, seed: Live2DM0Seed, patch: Record<string, unknown>): void {
  const document = ctx.services.live2dDocuments.get(seed.documentIds.preparation)
  ctx.services.live2dDocuments.applyEdit(
    document.id,
    { state: { ...document.state, ...patch }, source: 'manual', editRunId: null },
    document.rowVersion,
    IDS
  )
}

async function acceptBoardArt(ctx: TestApp, seed: Live2DM0Seed): Promise<{ assetId: string; bytes: Buffer }> {
  const art = await uploadArt(ctx, { r: 24, g: 96, b: 168 })
  applyPreparationState(ctx, seed, { boardArtAssetId: art.assetId })
  return art
}

async function startRun(
  ctx: TestApp,
  seed: Live2DM0Seed,
  payload: StartLive2DSeeThroughRunInput,
  key = 'see-through-key'
): Promise<StartResult> {
  const response = await ctx.app.inject({
    method: 'POST',
    url: `/api/v1/live2d-project-versions/${seed.live2dProjectVersionId}/layers/see-through-runs`,
    headers: { ...ctx.auth, 'idempotency-key': key },
    payload
  })
  expect(response.statusCode).toBe(202)
  return response.json<StartResult>()
}

async function terminalRun(ctx: TestApp, runId: string) {
  return waitFor(async () => {
    const run = await ctx.services.agent.harness.getRun(runId)
    return run !== null && isTerminalRunStatus(run.status) ? run : null
  })
}

interface InsertRunInput {
  documentId: string
  preparationDocumentId: string
  projectVersionId: string
  boardArtAssetId: string
  providerMode: 'private_worker' | 'hf_space'
  baseHash: string
  status: 'completed' | 'unknown_outcome'
  output: unknown
}

function insertDecomposeRun(ctx: TestApp, input: InsertRunInput): string {
  const runId = newId('agentRun')
  const sessionId = newId('agentSession')
  const now = ctx.clock.now()
  const context = {
    projectVersionId: input.projectVersionId,
    documentId: input.documentId,
    documentKind: 'layers',
    preparationDocumentId: input.preparationDocumentId,
    boardArtAssetId: input.boardArtAssetId,
    providerMode: input.providerMode
  }
  ctx.db.prepare('insert into agent_sessions (id, created_at) values (?, ?)').run(sessionId, now)
  ctx.db
    .prepare(
      `insert into agent_runs
       (id, session_id, parent_run_id, definition_id, definition_version, scope_kind, scope_id,
        status, input_hash, context_json, provider_connection_id, provider_model_id, idempotency_key,
        output_json, error_code, created_at, finished_at)
       values (?, ?, null, ?, ?, 'live2dDocument', ?, ?, ?, ?, null, null, ?, ?, null, ?, ?)`
    )
    .run(
      runId,
      sessionId,
      LIVE2D_LAYERS_DECOMPOSE_ID,
      LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
      input.documentId,
      input.status,
      hashCanonical({ run: runId }),
      JSON.stringify({
        input: context,
        baseHashes: { live2dDocument: input.baseHash },
        snapshotRef: null
      }),
      `idem-${runId}`,
      JSON.stringify(input.output),
      now,
      now
    )
  return runId
}

interface ProposalDefinition {
  definitionId: string
  definitionVersion: string
  proposalSchema: string
}

function insertCompletedProposalRun(
  ctx: TestApp,
  documentId: string,
  definition: ProposalDefinition,
  baseHash: string,
  payload: Record<string, unknown>
): string {
  const runId = newId('agentRun')
  const sessionId = newId('agentSession')
  const now = ctx.clock.now()
  ctx.db.prepare('insert into agent_sessions (id, created_at) values (?, ?)').run(sessionId, now)
  ctx.db
    .prepare(
      `insert into agent_runs
       (id, session_id, parent_run_id, definition_id, definition_version, scope_kind, scope_id,
        status, input_hash, context_json, provider_connection_id, provider_model_id, idempotency_key,
        output_json, error_code, created_at, finished_at)
       values (?, ?, null, ?, ?, 'live2dDocument', ?, 'completed', ?, ?, null, null, ?, ?, null, ?, ?)`
    )
    .run(
      runId,
      sessionId,
      definition.definitionId,
      definition.definitionVersion,
      documentId,
      hashCanonical({ run: runId }),
      JSON.stringify({ input: { documentId }, baseHashes: { live2dDocument: baseHash }, snapshotRef: null }),
      `idem-${runId}`,
      JSON.stringify({
        kind: 'proposal',
        proposalSchema: definition.proposalSchema,
        proposalHash: hashCanonical(payload),
        payload
      }),
      now,
      now
    )
  return runId
}

async function recordProposalCandidate(
  ctx: TestApp,
  documentId: string,
  definition: ProposalDefinition,
  candidateState: Record<string, unknown>
): Promise<string> {
  const document = ctx.services.live2dDocuments.get(documentId)
  const payload = { candidate: candidateState }
  const runId = insertCompletedProposalRun(ctx, documentId, definition, document.contentHash, payload)
  await ctx.services.live2dEditRuns.recordCandidate({
    agentRunId: runId,
    documentId,
    definitionId: definition.definitionId,
    definitionVersion: definition.definitionVersion,
    baseRowVersion: document.rowVersion,
    baseContentHash: document.contentHash,
    intent: '测试候选',
    operationSource: definition.definitionId === LIVE2D_LAYERS_IMPORT_PSD_ID ? 'manual' : 'ai',
    proposalSchema: definition.proposalSchema,
    proposalHash: hashCanonical(payload),
    context: {},
    candidateState,
    beforeAssetIds: [],
    afterAssetIds: [],
    evidence: {},
    ids: IDS
  })
  return runId
}

function decompositionPayload(psd: PsdAssetDto): Record<string, unknown> {
  return {
    schemaVersion: 'live2d-layer-decomposition/1',
    psdAssetId: psd.id,
    providerMode: 'private_worker',
    providerVersion: WORKER_VERSION,
    elapsedMs: 5,
    parametersHash: hashCanonical({ psdAssetId: psd.id }),
    warnings: [],
    candidate: createLayerDocumentCandidate({
      parsedPsd: layerCandidatePsdFromAsset(psd),
      sourceKind: 'see_through',
      sourceAssetId: psd.id
    })
  }
}

describe('hugging face space endpoint resolution', () => {
  it('defaults to the direct runtime host with the canonical space id', () => {
    expect(seeThroughProviderConfigFromEnv({}).hf).toMatchObject({
      spaceUrl: 'https://24yearsold-see-through-demo.hf.space',
      spaceId: '24yearsold/see-through-demo',
      revision: 'main'
    })
  })

  it('normalizes the spaces web page and keeps direct or local hosts usable', () => {
    expect(
      seeThroughProviderConfigFromEnv({
        AGENT2LIVE_SEE_THROUGH_HF_SPACE_URL: 'https://huggingface.co/spaces/acme/see-through/tree/main'
      }).hf
    ).toMatchObject({ spaceUrl: 'https://acme-see-through.hf.space', spaceId: 'acme/see-through' })

    const direct = seeThroughProviderConfigFromEnv({
      AGENT2LIVE_SEE_THROUGH_HF_SPACE_URL: 'http://127.0.0.1:7860/'
    }).hf
    expect(direct?.spaceUrl).toBe('http://127.0.0.1:7860')
    expect(direct?.spaceId).toBeUndefined()

    expect(
      seeThroughProviderConfigFromEnv({
        AGENT2LIVE_SEE_THROUGH_HF_SPACE_URL: 'http://127.0.0.1:7860',
        AGENT2LIVE_SEE_THROUGH_HF_SPACE_ID: 'acme/local-space'
      }).hf?.spaceId
    ).toBe('acme/local-space')

    expect(normalizeHfSpaceUrl('https://acme-demo.hf.space/gradio_api')).toEqual({
      spaceUrl: 'https://acme-demo.hf.space/gradio_api',
      spaceId: null
    })
  })

  it('compares credential scope by origin instead of URL prefix', () => {
    expect(sameOrigin('https://space.example/file.psd', 'https://space.example')).toBe(true)
    expect(sameOrigin('https://space.example:8443/file.psd', 'https://space.example')).toBe(false)
    expect(sameOrigin('https://space.example.evil/file.psd', 'https://space.example')).toBe(false)
  })

  it('does not reuse environment credentials with a different per-run address', () => {
    const base: SeeThroughProviderConfig = {
      worker: { baseUrl: 'http://127.0.0.1:8080', token: 'environment-worker-secret' },
      hf: {
        spaceUrl: 'https://trusted-space.hf.space',
        token: 'environment-hf-secret',
        revision: 'main'
      }
    }
    expect(
      resolveSeeThroughProviderConfig(base, 'private_worker', { baseUrl: 'http://127.0.0.1:9090' }, undefined)
        .worker?.token
    ).toBeUndefined()
    expect(
      resolveSeeThroughProviderConfig(
        base,
        'hf_space',
        { baseUrl: 'https://untrusted-space.hf.space' },
        undefined
      ).hf?.token
    ).toBeUndefined()
  })

  it('rejects an oversized PSD download before reading the body', async () => {
    const hf = await startHfServer({ stream: sseComplete('/tmp/layers.psd') })
    try {
      const provider = createSeeThroughProvider('hf_space', {
        hf: {
          spaceUrl: hf.url,
          spaceId: HF_SPACE_ID,
          revision: HF_REVISION,
          timeoutMs: 2_000,
          maxPsdBytes: 16
        }
      })
      const failure = await rejectionOf(
        provider.run(
          {
            imageBytes: Buffer.from([1, 2, 3]),
            contentType: 'image/png',
            originalName: 'layer-ready.png'
          },
          new AbortController().signal
        )
      )
      expect(failure).toMatchObject({
        code: 'LIVE2D_DECOMPOSE_OUTPUT_INVALID',
        details: { provider: 'hf_space', reason: 'psd_too_large' }
      })
    } finally {
      await hf.close()
    }
  })
})

describe('bounded remote PSD streaming', () => {
  function limitedError(reason: string): Error {
    const error = new Error(reason) as Error & { code: string }
    error.code = 'LIVE2D_DECOMPOSE_OUTPUT_INVALID'
    return error
  }

  it('aborts a stream without content-length as soon as the cap is crossed', async () => {
    let pulls = 0
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1
        controller.enqueue(new Uint8Array(9))
        if (pulls > 3) controller.close()
      }
    })
    const response = new Response(stream)
    await expect(
      readLimitedResponseBytes(response, {
        maxBytes: 8,
        tooLarge: limitedError,
        sizeMismatch: limitedError
      })
    ).rejects.toThrow('psd_too_large')
    expect(pulls).toBe(1)
  })

  it('rejects a content-length above the cap before consuming the body', async () => {
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(4))
          controller.close()
        }
      }),
      { headers: { 'content-length': '4096' } }
    )
    await expect(
      readLimitedResponseBytes(response, {
        maxBytes: 1024,
        tooLarge: limitedError,
        sizeMismatch: limitedError
      })
    ).rejects.toThrow('psd_too_large')
  })
})

describe('See-through worker runs', () => {
  it('decomposes the accepted layer-ready art into exactly one AI candidate', async () => {
    const psd = fixturePsdBytes()
    const worker = await startWorkerServer(psd)
    const { ctx, seed } = await fixture({
      factory: () =>
        createSeeThroughProvider('private_worker', {
          worker: { baseUrl: worker.url, token: 'worker-secret', pollIntervalMs: 5 }
        })
    })
    try {
      const ready = await acceptBoardArt(ctx, seed)
      const started = await startRun(ctx, seed, { providerMode: 'private_worker' })
      const replay = await startRun(ctx, seed, { providerMode: 'private_worker' })
      expect(replay.agentRunId).toBe(started.agentRunId)

      const run = await terminalRun(ctx, started.agentRunId)
      expect(run.status).toBe('completed')

      const editRun = await waitFor(
        () => ctx.services.live2dEditRuns.listForDocument(seed.documentIds.layers)[0] ?? null
      )
      expect(editRun).toMatchObject({
        agentRunId: started.agentRunId,
        documentId: seed.documentIds.layers,
        operationSource: 'ai',
        status: 'preview_ready',
        proposalSchema: LIVE2D_LAYERS_DECOMPOSE_PROPOSAL_SCHEMA
      })
      expectDecomposeContext(editRun, ready.assetId)
      expect(editRun.context.providerVersion).toBe(WORKER_VERSION)
      expect(editRun.context.parametersHash).toMatch(/^[0-9a-f]{64}$/)
      expect(editRun.context.warnings).toEqual([])
      expect(editRun.evidence.providerVersion).toBe(WORKER_VERSION)
      expect(editRun.evidence.parametersHash).toBe(editRun.context.parametersHash)
      expect(editRun.evidence.elapsedMs).toEqual(expect.any(Number))

      const candidate = live2dLayerDocumentStateSchema.parse(editRun.candidateState)
      expect(candidate.sourceKind).toBe('see_through')
      expect(candidate.bindingReadyPsdAssetId).toBe(editRun.context.psdAssetId)
      const psdAsset = ctx.services.live2dPsdAssets.get(String(editRun.context.psdAssetId))
      expect(psdAsset.sha256).toBe(sha256Hex(psd))
      expect(candidate.items).toHaveLength(psdAsset.metadata.layers.length)
      expect(editRun.beforeAssetIds).toEqual([])
      expect(editRun.afterAssetIds).toContain(candidate.items[0]?.previewAssetId)

      expect(worker.log.health).toBeGreaterThanOrEqual(1)
      expect(worker.log.jobs).toHaveLength(1)
      expect(worker.log.jobs[0]).toMatchObject({ protocolVersion: 1, uploadId: 'upload_1' })
      expect(worker.log.uploads[0]?.sha256).toBe(sha256Hex(ready.bytes))
      expect(worker.log.uploads[0]?.sha256).not.toBe(
        sha256Hex(ctx.services.assets.openContent(seed.primaryArtworkAssetId).bytes)
      )

      const untouched = ctx.services.live2dDocuments.get(seed.documentIds.layers)
      expect(untouched.rowVersion).toBe(1)
      expect(untouched.state).toEqual({})

      const listed = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/live2d-project-versions/${seed.live2dProjectVersionId}/layers/candidates`,
        headers: ctx.auth
      })
      expect(listed.statusCode).toBe(200)
      expect(listed.json<{ items: Array<{ id: string }> }>().items).toMatchObject([{ id: editRun.id }])

      const runs = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/live2d-project-versions/${seed.live2dProjectVersionId}/layers/runs`,
        headers: ctx.auth
      })
      expect(runs.statusCode).toBe(200)
      expect(runs.json<{ items: Array<Record<string, unknown>> }>().items).toMatchObject([
        {
          id: started.agentRunId,
          definitionId: LIVE2D_LAYERS_DECOMPOSE_ID,
          status: 'completed',
          errorCode: null
        }
      ])

      const accepted = ctx.services.live2dEditRuns.accept(
        seed.documentIds.layers,
        editRun.id,
        untouched.rowVersion,
        IDS
      )
      expect(accepted.state).toEqual(candidate)
      expect(ctx.services.live2dDocuments.listOperations(seed.documentIds.layers)[0]).toMatchObject({
        source: 'ai',
        status: 'applied'
      })
    } finally {
      await ctx.close()
      await worker.close()
    }
  })

  it('fails closed when the worker download omits the checksum header', async () => {
    const worker = await startWorkerServer(fixturePsdBytes(), { omitChecksum: true })
    try {
      const provider = createSeeThroughProvider('private_worker', {
        worker: { baseUrl: worker.url, pollIntervalMs: 5 }
      })
      const failure = await rejectionOf(
        provider.run(
          {
            imageBytes: Buffer.from([1, 2, 3]),
            contentType: 'image/png',
            originalName: 'layer-ready.png'
          },
          new AbortController().signal
        )
      )
      expect(failure).toMatchObject({
        code: 'LIVE2D_DECOMPOSE_OUTPUT_INVALID',
        details: { provider: 'private_worker', reason: 'psd_checksum_missing' }
      })
    } finally {
      await worker.close()
    }
  })

  it('rejects an oversized worker PSD download', async () => {
    const worker = await startWorkerServer(fixturePsdBytes())
    try {
      const provider = createSeeThroughProvider('private_worker', {
        worker: { baseUrl: worker.url, pollIntervalMs: 5, maxPsdBytes: 16 }
      })
      const failure = await rejectionOf(
        provider.run(
          {
            imageBytes: Buffer.from([1, 2, 3]),
            contentType: 'image/png',
            originalName: 'layer-ready.png'
          },
          new AbortController().signal
        )
      )
      expect(failure).toMatchObject({
        code: 'LIVE2D_DECOMPOSE_OUTPUT_INVALID',
        details: { provider: 'private_worker', reason: 'psd_too_large' }
      })
    } finally {
      await worker.close()
    }
  })

  it('fails the run without a candidate when the worker PSD cannot be parsed', async () => {
    const broken = Buffer.concat([Buffer.from('8BPS', 'ascii'), Buffer.alloc(64, 1)])
    const worker = await startWorkerServer(broken)
    const { ctx, seed } = await fixture({
      factory: () =>
        createSeeThroughProvider('private_worker', {
          worker: { baseUrl: worker.url, pollIntervalMs: 5 }
        })
    })
    try {
      await acceptBoardArt(ctx, seed)
      const started = await startRun(ctx, seed, { providerMode: 'private_worker' })
      const run = await terminalRun(ctx, started.agentRunId)
      expect(run.status).toBe('failed')
      expect(run.errorCode).toBe('LIVE2D_DECOMPOSE_OUTPUT_INVALID')
      await new Promise((resolve) => setTimeout(resolve, 100))
      expect(ctx.services.live2dEditRuns.listForDocument(seed.documentIds.layers)).toEqual([])
      expect(ctx.services.live2dDocuments.get(seed.documentIds.layers).state).toEqual({})

      const discovered = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/live2d-project-versions/${seed.live2dProjectVersionId}/layers/runs`,
        headers: ctx.auth
      })
      expect(discovered.json<{ items: Array<Record<string, unknown>> }>().items).toMatchObject([
        { id: started.agentRunId, status: 'failed', errorCode: 'LIVE2D_DECOMPOSE_OUTPUT_INVALID' }
      ])
    } finally {
      await ctx.close()
      await worker.close()
    }
  })

  it('finalizes an interrupted completed run once and never retries an unknown outcome', async () => {
    const { ctx, seed } = await fixture(undefined)
    try {
      const ready = await acceptBoardArt(ctx, seed)
      const psd = await ctx.services.live2dPsdAssets.ingest({
        bytes: fixturePsdBytes(),
        originalName: 'see-through.psd'
      })
      const payload = decompositionPayload(psd)
      const layers = ctx.services.live2dDocuments.get(seed.documentIds.layers)
      const completed = insertDecomposeRun(ctx, {
        documentId: seed.documentIds.layers,
        preparationDocumentId: seed.documentIds.preparation,
        projectVersionId: seed.live2dProjectVersionId,
        boardArtAssetId: ready.assetId,
        providerMode: 'private_worker',
        baseHash: layers.contentHash,
        status: 'completed',
        output: {
          kind: 'proposal',
          proposalSchema: LIVE2D_LAYERS_DECOMPOSE_PROPOSAL_SCHEMA,
          proposalHash: hashCanonical(payload),
          payload
        }
      })
      const unknown = insertDecomposeRun(ctx, {
        documentId: seed.documentIds.layers,
        preparationDocumentId: seed.documentIds.preparation,
        projectVersionId: seed.live2dProjectVersionId,
        boardArtAssetId: ready.assetId,
        providerMode: 'private_worker',
        baseHash: layers.contentHash,
        status: 'unknown_outcome',
        output: {
          kind: 'proposal',
          proposalSchema: LIVE2D_LAYERS_DECOMPOSE_PROPOSAL_SCHEMA,
          proposalHash: hashCanonical(payload),
          payload
        }
      })

      await ctx.services.live2dSeeThrough.reconcile()
      await ctx.services.live2dSeeThrough.reconcile()

      const runs = ctx.services.live2dEditRuns.listForDocument(seed.documentIds.layers)
      expect(runs).toHaveLength(1)
      expect(runs[0]).toMatchObject({
        agentRunId: completed,
        operationSource: 'ai',
        proposalSchema: LIVE2D_LAYERS_DECOMPOSE_PROPOSAL_SCHEMA
      })
      const rows = ctx.db
        .prepare('select id, status from agent_runs where id in (?, ?) order by id')
        .all(completed, unknown) as Array<{ id: string; status: string }>
      expect(rows.find((row) => row.id === unknown)?.status).toBe('unknown_outcome')
      expect(rows).toHaveLength(2)
    } finally {
      await ctx.close()
    }
  })
})

describe('See-through hugging face provider', () => {
  it('records the space revision when a scripted SSE result completes', async () => {
    const psd = fixturePsdBytes()
    const hf = await startHfServer({ stream: sseComplete('/tmp/layers.psd'), psd })
    const { ctx, seed } = await fixture({
      factory: () =>
        createSeeThroughProvider('hf_space', {
          hf: {
            spaceUrl: hf.url,
            spaceId: HF_SPACE_ID,
            revision: HF_REVISION,
            timeoutMs: 5_000
          }
        })
    })
    try {
      await acceptBoardArt(ctx, seed)
      const started = await startRun(ctx, seed, {
        providerMode: 'hf_space'
      })
      const run = await terminalRun(ctx, started.agentRunId)
      expect(run.status).toBe('completed')
      const editRun = await waitFor(
        () => ctx.services.live2dEditRuns.listForDocument(seed.documentIds.layers)[0] ?? null
      )
      expect(editRun.context.providerVersion).toBe(`${HF_SPACE_ID}@${HF_REVISION}`)
      expect(editRun.context.providerMode).toBe('hf_space')
      expect(editRun.evidence.providerRevision).toBe(HF_REVISION)
      expect(editRun.evidence.elapsedMs).toEqual(expect.any(Number))
      expect(hf.log.info).toBe(1)
      expect(hf.log.uploads).toBe(1)
      expect(hf.log.queueCalls).toBe(1)
      expect(hf.log.downloads).toBe(1)
    } finally {
      await ctx.close()
      await hf.close()
    }
  })

  it('maps the ZeroGPU quota error and never queues a second call', async () => {
    const hf = await startHfServer({
      stream: 'event: error\ndata: ZeroGPU quota exceeded for this account\n\n'
    })
    try {
      const provider = createSeeThroughProvider('hf_space', {
        hf: { spaceUrl: hf.url, spaceId: HF_SPACE_ID, revision: HF_REVISION, timeoutMs: 2_000 }
      })
      const failure = await rejectionOf(
        provider.run(
          {
            imageBytes: fixturePsdBytes().subarray(0, 16),
            contentType: 'image/png',
            originalName: 'layer-ready.png'
          },
          new AbortController().signal
        )
      )
      expect(failure).toMatchObject({
        code: 'LIVE2D_DECOMPOSE_QUOTA',
        details: { provider: 'hf_space' }
      })
      expect(hf.log.queueCalls).toBe(1)
      expect(hf.log.streams).toBe(1)
    } finally {
      await hf.close()
    }
  })

  it('times out without retrying the queue', async () => {
    const hf = await startHfServer({
      stream: 'event: heartbeat\ndata: null\n\n',
      hang: true
    })
    try {
      const provider = createSeeThroughProvider('hf_space', {
        hf: { spaceUrl: hf.url, spaceId: HF_SPACE_ID, revision: HF_REVISION, timeoutMs: 200 }
      })
      const failure = await rejectionOf(
        provider.run(
          {
            imageBytes: Buffer.from([1, 2, 3]),
            contentType: 'image/png',
            originalName: 'layer-ready.png'
          },
          new AbortController().signal
        )
      )
      expect(failure).toMatchObject({
        code: 'LIVE2D_DECOMPOSE_UNAVAILABLE',
        details: { provider: 'hf_space', reason: 'timeout' }
      })
      expect(hf.log.queueCalls).toBe(1)
    } finally {
      await hf.close()
    }
  })

  it('treats an unexpected SSE payload as schema drift without a second queue', async () => {
    const hf = await startHfServer({ stream: 'event: complete\ndata: [42]\n\n' })
    try {
      const provider = createSeeThroughProvider('hf_space', {
        hf: { spaceUrl: hf.url, spaceId: HF_SPACE_ID, revision: HF_REVISION, timeoutMs: 2_000 }
      })
      const failure = await rejectionOf(
        provider.run(
          {
            imageBytes: Buffer.from([1, 2, 3]),
            contentType: 'image/png',
            originalName: 'layer-ready.png'
          },
          new AbortController().signal
        )
      )
      expect(failure).toMatchObject({
        code: 'LIVE2D_DECOMPOSE_OUTPUT_INVALID',
        details: { provider: 'hf_space', reason: 'schema_drift' }
      })
      expect(hf.log.queueCalls).toBe(1)
    } finally {
      await hf.close()
    }
  })

  it('rejects a drifted inference schema before uploading anything', async () => {
    const hf = await startHfServer({
      infoParameters: ['prompt'],
      stream: sseComplete('/tmp/layers.psd')
    })
    try {
      const provider = createSeeThroughProvider('hf_space', {
        hf: { spaceUrl: hf.url, spaceId: HF_SPACE_ID, revision: HF_REVISION, timeoutMs: 2_000 }
      })
      const failure = await rejectionOf(
        provider.run(
          {
            imageBytes: Buffer.from([1, 2, 3]),
            contentType: 'image/png',
            originalName: 'layer-ready.png'
          },
          new AbortController().signal
        )
      )
      expect(failure).toMatchObject({ code: 'LIVE2D_DECOMPOSE_OUTPUT_INVALID' })
      expect(hf.log.uploads).toBe(0)
      expect(hf.log.queueCalls).toBe(0)
    } finally {
      await hf.close()
    }
  })
})

describe('See-through service guards', () => {
  it('starts a hugging face run without an upload consent parameter', async () => {
    const { ctx, seed } = await fixture(undefined)
    try {
      await acceptBoardArt(ctx, seed)
      const started = await ctx.services.live2dSeeThrough.start(
        seed.live2dProjectVersionId,
        { providerMode: 'hf_space' },
        'consent-absent',
        IDS
      )
      expect(started.agentRunId).toMatch(/^arun_/)
      const row = ctx.db
        .prepare('select context_json from agent_runs where id = ?')
        .get(started.agentRunId) as { context_json: string }
      expect(JSON.parse(row.context_json).input).not.toHaveProperty('consentHash')
    } finally {
      await ctx.close()
    }
  })

  it('rejects manual_psd because the PSD import route owns that path', async () => {
    const { ctx, seed } = await fixture(undefined)
    try {
      await acceptBoardArt(ctx, seed)
      const failure = await rejectionOf(
        ctx.services.live2dSeeThrough.start(
          seed.live2dProjectVersionId,
          { providerMode: 'manual_psd' },
          'manual-key',
          IDS
        )
      )
      expect(failure).toMatchObject({ code: 'REQUEST_INVALID' })
      expect(String(failure.details.reason)).toMatch(/PSD/)
      const count = ctx.db
        .prepare('select count(*) as count from agent_runs where definition_id = ?')
        .get(LIVE2D_LAYERS_DECOMPOSE_ID) as { count: number }
      expect(count.count).toBe(0)
    } finally {
      await ctx.close()
    }
  })

  it('refuses to start without an accepted board art on the preparation document', async () => {
    const { ctx, seed } = await fixture(undefined)
    try {
      const failure = await rejectionOf(
        ctx.services.live2dSeeThrough.start(
          seed.live2dProjectVersionId,
          { providerMode: 'hf_space' },
          'no-art',
          IDS
        )
      )
      expect(failure.code).toBe('REQUEST_INVALID')
    } finally {
      await ctx.close()
    }
  })

  it('starts a See-through run over HTTP and rejects the retired consentHash field', async () => {
    const { ctx, seed } = await fixture(undefined)
    try {
      await acceptBoardArt(ctx, seed)
      const response = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/live2d-project-versions/${seed.live2dProjectVersionId}/layers/see-through-runs`,
        headers: { ...ctx.auth, 'idempotency-key': 'consent-route' },
        payload: { providerMode: 'hf_space' }
      })
      expect(response.statusCode).toBe(202)
      expect(response.json<StartResult>().agentRunId).toMatch(/^arun_/)
      const retired = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/live2d-project-versions/${seed.live2dProjectVersionId}/layers/see-through-runs`,
        headers: { ...ctx.auth, 'idempotency-key': 'consent-retired-route' },
        payload: { providerMode: 'hf_space', consentHash: 'c'.repeat(64) }
      })
      expect(retired.statusCode).toBe(400)
      expect(retired.json<ProblemJson>().error.code).toBe('REQUEST_INVALID')
    } finally {
      await ctx.close()
    }
  })
})

describe('See-through provider availability', () => {
  it('uses a per-run worker URL and resolves its token reference', async () => {
    const worker = await startWorkerServer(fixturePsdBytes())
    const tokenRef = newId('secretRef')
    const providerConfigs: Array<SeeThroughProviderConfig | undefined> = []
    const { ctx, seed } = await fixture({
      config: {},
      factory: (mode, config) => {
        providerConfigs.push(config)
        return createSeeThroughProvider(mode, config ?? {})
      },
      secrets: {
        resolve: async (value) => {
          expect(value).toBe(tokenRef)
          return 'per-run-worker-secret'
        },
        redact: (value) => value
      }
    })
    try {
      await acceptBoardArt(ctx, seed)
      const started = await startRun(
        ctx,
        seed,
        {
          providerMode: 'private_worker',
          providerConfig: { baseUrl: worker.url, tokenRef }
        },
        'per-run-worker'
      )
      const run = await terminalRun(ctx, started.agentRunId)
      expect(run.status).toBe('completed')
      expect(providerConfigs).toEqual([{ worker: { baseUrl: worker.url, token: 'per-run-worker-secret' } }])
    } finally {
      await worker.close()
      await ctx.close()
    }
  })

  it('preserves environment configuration when provider overrides are partial', async () => {
    const worker = await startWorkerServer(fixturePsdBytes())
    const tokenRef = newId('secretRef')
    let providerConfig: SeeThroughProviderConfig | undefined
    const { ctx, seed } = await fixture({
      config: {
        worker: { baseUrl: worker.url, token: 'environment-worker-secret' }
      },
      modes: ['private_worker'],
      factory: (mode, config) => {
        providerConfig = config
        return createSeeThroughProvider(mode, config ?? {})
      },
      secrets: {
        resolve: async () => 'per-run-worker-secret',
        redact: (value) => value
      }
    })
    try {
      await acceptBoardArt(ctx, seed)
      const started = await startRun(
        ctx,
        seed,
        { providerMode: 'private_worker', providerConfig: { tokenRef } },
        'partial-worker-config'
      )
      const run = await terminalRun(ctx, started.agentRunId)
      expect(run.status).toBe('completed')
      expect(providerConfig).toEqual({
        worker: { baseUrl: worker.url, token: 'per-run-worker-secret' }
      })
    } finally {
      await worker.close()
      await ctx.close()
    }
  })

  it('fails closed when a per-run token reference is missing', async () => {
    const worker = await startWorkerServer(fixturePsdBytes())
    const missingRef = newId('secretRef')
    const { ctx, seed } = await fixture({
      config: {},
      factory: (mode, config) =>
        createSeeThroughProvider(mode, config ?? { worker: { baseUrl: worker.url } }),
      secrets: {
        resolve: async () => {
          throw new AppError('PROVIDER_NOT_CONFIGURED', {})
        },
        redact: (value) => value
      }
    })
    try {
      await acceptBoardArt(ctx, seed)
      const started = await startRun(
        ctx,
        seed,
        {
          providerMode: 'private_worker',
          providerConfig: { baseUrl: worker.url, tokenRef: missingRef }
        },
        'missing-worker-secret'
      )
      const run = await terminalRun(ctx, started.agentRunId)
      expect(run.status).toBe('failed')
      expect(run.errorCode).toBe('LIVE2D_DECOMPOSE_UNAVAILABLE')
      expect(worker.log.health).toBe(0)
    } finally {
      await worker.close()
      await ctx.close()
    }
  })

  it('rejects unconfigured remote modes before creating a run', async () => {
    const { ctx, seed } = await fixture({ config: {} })
    try {
      await acceptBoardArt(ctx, seed)
      const workerFailure = await rejectionOf(
        ctx.services.live2dSeeThrough.start(
          seed.live2dProjectVersionId,
          { providerMode: 'private_worker' },
          'unconfigured-worker',
          IDS
        )
      )
      expect(workerFailure).toMatchObject({
        code: 'LIVE2D_DECOMPOSE_UNAVAILABLE',
        details: { provider: 'private_worker', reason: 'not_configured' }
      })
      const hfFailure = await rejectionOf(
        ctx.services.live2dSeeThrough.start(
          seed.live2dProjectVersionId,
          { providerMode: 'hf_space' },
          'unconfigured-hf',
          IDS
        )
      )
      expect(hfFailure).toMatchObject({
        code: 'LIVE2D_DECOMPOSE_UNAVAILABLE',
        details: { provider: 'hf_space', reason: 'not_configured' }
      })
      const count = ctx.db
        .prepare('select count(*) as count from agent_runs where definition_id = ?')
        .get(LIVE2D_LAYERS_DECOMPOSE_ID) as { count: number }
      expect(count.count).toBe(0)
    } finally {
      await ctx.close()
    }
  })

  it('preserves a provider configuration AppError as the run failure code', async () => {
    const { ctx, seed } = await fixture({ config: {}, modes: ['private_worker'] })
    try {
      await acceptBoardArt(ctx, seed)
      const started = await startRun(ctx, seed, { providerMode: 'private_worker' })
      const run = await terminalRun(ctx, started.agentRunId)
      expect(run.status).toBe('failed')
      expect(run.errorCode).toBe('LIVE2D_DECOMPOSE_UNAVAILABLE')
    } finally {
      await ctx.close()
    }
  })

  it('reports the configured modes over HTTP without exposing addresses', async () => {
    const { ctx, seed } = await fixture({ config: {} })
    try {
      const response = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/live2d-project-versions/${seed.live2dProjectVersionId}/layers/see-through-modes`,
        headers: ctx.auth
      })
      expect(response.statusCode).toBe(200)
      expect(response.json<{ modes: string[] }>()).toEqual({ modes: [] })
    } finally {
      await ctx.close()
    }
  })
})

describe('layer candidate scoping', () => {
  const IMPORT_DEFINITION: ProposalDefinition = {
    definitionId: LIVE2D_LAYERS_IMPORT_PSD_ID,
    definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
    proposalSchema: LIVE2D_LAYERS_IMPORT_PSD_PROPOSAL_SCHEMA
  }
  const DECOMPOSE_DEFINITION: ProposalDefinition = {
    definitionId: LIVE2D_LAYERS_DECOMPOSE_ID,
    definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
    proposalSchema: LIVE2D_LAYERS_DECOMPOSE_PROPOSAL_SCHEMA
  }
  const OPTIMIZE_DEFINITION: ProposalDefinition = {
    definitionId: 'live2d.layers.optimize',
    definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
    proposalSchema: LIVE2D_LAYER_AGENT_PROPOSAL_SCHEMA
  }

  it('keeps decompose candidates separate from layer agent candidates and still discovers import runs', async () => {
    const { ctx, seed } = await fixture(undefined)
    try {
      const importRunId = await recordProposalCandidate(ctx, seed.documentIds.layers, IMPORT_DEFINITION, {
        value: 1
      })
      ctx.clock.advance(1_000)
      const decomposeRunId = await recordProposalCandidate(
        ctx,
        seed.documentIds.layers,
        DECOMPOSE_DEFINITION,
        { value: 2 }
      )
      ctx.clock.advance(1_000)
      const optimizeRunId = await recordProposalCandidate(ctx, seed.documentIds.layers, OPTIMIZE_DEFINITION, {
        value: 3
      })

      const unfiltered = ctx.services.live2dEditRuns.listForDocument(seed.documentIds.layers)
      expect(unfiltered.map((run) => run.agentRunId)).toEqual([optimizeRunId, decomposeRunId, importRunId])

      const candidates = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/live2d-project-versions/${seed.live2dProjectVersionId}/layers/candidates`,
        headers: ctx.auth
      })
      // 导入直接写文档，候选列表只保留分解结果；历史导入候选不再混入。
      expect(
        candidates.json<{ items: Array<{ agentRunId: string }> }>().items.map((item) => item.agentRunId)
      ).toEqual([decomposeRunId])

      const agentCandidates = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/live2d-documents/${seed.documentIds.layers}/layer-agent-runs`,
        headers: ctx.auth
      })
      expect(
        agentCandidates.json<{ items: Array<{ agentRunId: string }> }>().items.map((item) => item.agentRunId)
      ).toEqual([optimizeRunId])

      const runs = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/live2d-project-versions/${seed.live2dProjectVersionId}/layers/runs`,
        headers: ctx.auth
      })
      expect(runs.json<{ items: Array<{ id: string }> }>().items.map((item) => item.id)).toEqual([
        decomposeRunId,
        importRunId
      ])
    } finally {
      await ctx.close()
    }
  })
})

function expectDecomposeContext(editRun: { context: Record<string, unknown> }, boardAssetId: string): void {
  expect(editRun.context).toMatchObject({ boardArtAssetId: boardAssetId, providerMode: 'private_worker' })
  expect(editRun.context).not.toHaveProperty('layerReadyArtAssetId')
}

function thrownError(run: () => unknown): AppError {
  try {
    run()
  } catch (error) {
    if (error instanceof AppError) return error
    throw error
  }
  throw new Error('expected the call to throw')
}

async function insertCompletedDecomposeRun(
  ctx: TestApp,
  seed: Live2DM0Seed,
  boardArtAssetId: string,
  status: 'completed' | 'unknown_outcome' = 'completed'
): Promise<{ runId: string; psdAssetId: string }> {
  const psd = await ctx.services.live2dPsdAssets.ingest({
    bytes: fixturePsdBytes(),
    originalName: 'see-through.psd'
  })
  const payload = decompositionPayload(psd)
  const layers = ctx.services.live2dDocuments.get(seed.documentIds.layers)
  const runId = insertDecomposeRun(ctx, {
    documentId: seed.documentIds.layers,
    preparationDocumentId: seed.documentIds.preparation,
    projectVersionId: seed.live2dProjectVersionId,
    boardArtAssetId,
    providerMode: 'private_worker',
    baseHash: layers.contentHash,
    status,
    output: {
      kind: 'proposal',
      proposalSchema: LIVE2D_LAYERS_DECOMPOSE_PROPOSAL_SCHEMA,
      proposalHash: hashCanonical(payload),
      payload
    }
  })
  return { runId, psdAssetId: psd.id }
}

async function acceptBoardCandidate(ctx: TestApp, seed: Live2DM0Seed, assetId: string): Promise<void> {
  const document = ctx.services.live2dDocuments.get(seed.documentIds.preparation)
  const payload = {
    schemaVersion: 'live2d-board-generation/1',
    assetId,
    width: 320,
    height: 480,
    boardReferenceAssets: [],
    mainContentHash: 'a'.repeat(64),
    promptHash: 'b'.repeat(64),
    generationSeq: 1,
    providerVersion: 'mock'
  }
  const runId = newId('agentRun')
  const sessionId = newId('agentSession')
  const now = ctx.clock.now()
  ctx.db.prepare('insert into agent_sessions (id, created_at) values (?, ?)').run(sessionId, now)
  ctx.db
    .prepare(
      `insert into agent_runs
       (id, session_id, parent_run_id, definition_id, definition_version, scope_kind, scope_id,
        status, input_hash, context_json, provider_connection_id, provider_model_id, idempotency_key,
        output_json, error_code, created_at, finished_at)
       values (?, ?, null, ?, ?, 'live2dDocument', ?, 'completed', ?, ?, null, null, ?, ?, null, ?, ?)`
    )
    .run(
      runId,
      sessionId,
      'live2d.preparation.board_generate',
      '1.0.0',
      document.id,
      hashCanonical({ runId }),
      JSON.stringify({
        input: { documentId: document.id },
        baseHashes: { live2dDocument: document.contentHash },
        snapshotRef: null
      }),
      `idem-${runId}`,
      JSON.stringify({
        kind: 'proposal',
        proposalSchema: 'live2d-board-generation/1',
        proposalHash: hashCanonical(payload),
        payload
      }),
      now,
      now
    )
  const candidate = await ctx.services.live2dEditRuns.recordCandidate({
    agentRunId: runId,
    documentId: document.id,
    definitionId: 'live2d.preparation.board_generate',
    definitionVersion: '1.0.0',
    baseRowVersion: document.rowVersion,
    baseContentHash: document.contentHash,
    intent: '生成角色板',
    operationSource: 'ai',
    proposalSchema: 'live2d-board-generation/1',
    proposalHash: hashCanonical(payload),
    context: { generationSeq: 1 },
    candidateState: {
      ...document.state,
      boardArtAssetId: assetId,
      boardArtContentHash: 'a'.repeat(64),
      boardReferenceAssets: [],
      ready: true
    },
    beforeAssetIds: [],
    afterAssetIds: [assetId],
    evidence: {},
    ids: IDS
  })
  ctx.services.live2dEditRuns.accept(document.id, candidate.id, document.rowVersion, IDS)
}

async function workerFixture(psd: Buffer) {
  const worker = await startWorkerServer(psd)
  const { ctx, seed } = await fixture({
    factory: () =>
      createSeeThroughProvider('private_worker', {
        worker: { baseUrl: worker.url, token: 'worker-secret', pollIntervalMs: 5 }
      })
  })
  return { ctx, seed, worker }
}

describe('see-through main art ownership', () => {
  it('refuses a legacy-only layer-ready key and creates no run', async () => {
    const { ctx, seed } = await fixture(undefined)
    try {
      const legacy = await uploadArt(ctx, { r: 10, g: 20, b: 30 })
      applyPreparationState(ctx, seed, { layerReadyArtAssetId: legacy.assetId })
      const failure = await rejectionOf(
        ctx.services.live2dSeeThrough.start(
          seed.live2dProjectVersionId,
          { providerMode: 'hf_space' },
          'legacy-only-art',
          IDS
        )
      )
      expect(failure.code).toBe('REQUEST_INVALID')
      const count = ctx.db
        .prepare('select count(*) as count from agent_runs where definition_id = ?')
        .get(LIVE2D_LAYERS_DECOMPOSE_ID) as { count: number }
      expect(count.count).toBe(0)
    } finally {
      await ctx.close()
    }
  })

  it('decomposes the board art when the board and legacy keys conflict', async () => {
    const { ctx, seed, worker } = await workerFixture(fixturePsdBytes())
    try {
      const board = await uploadArt(ctx, { r: 4, g: 8, b: 16 })
      const legacy = await uploadArt(ctx, { r: 200, g: 180, b: 160 })
      applyPreparationState(ctx, seed, {
        boardArtAssetId: board.assetId,
        layerReadyArtAssetId: legacy.assetId
      })
      const started = await startRun(ctx, seed, { providerMode: 'private_worker' }, 'conflict-art')
      const run = await terminalRun(ctx, started.agentRunId)
      expect(run.status).toBe('completed')
      expect(worker.log.uploads[0]?.sha256).toBe(sha256Hex(board.bytes))
      expect(worker.log.uploads[0]?.sha256).not.toBe(sha256Hex(legacy.bytes))
      const editRun = await waitFor(
        () => ctx.services.live2dEditRuns.listForDocument(seed.documentIds.layers)[0] ?? null
      )
      expect(editRun.context).toMatchObject({ boardArtAssetId: board.assetId })
      expect(editRun.context).not.toHaveProperty('layerReadyArtAssetId')
    } finally {
      await ctx.close()
      await worker.close()
    }
  })

  it('freezes the board art key in the run context', async () => {
    const { ctx, seed } = await fixture(undefined)
    try {
      const ready = await acceptBoardArt(ctx, seed)
      const started = await ctx.services.live2dSeeThrough.start(
        seed.live2dProjectVersionId,
        { providerMode: 'hf_space' },
        'board-art-context',
        IDS
      )
      const row = ctx.db
        .prepare('select context_json from agent_runs where id = ?')
        .get(started.agentRunId) as { context_json: string }
      const input = JSON.parse(row.context_json).input as Record<string, unknown>
      expect(input).toMatchObject({ boardArtAssetId: ready.assetId })
      expect(input).not.toHaveProperty('layerReadyArtAssetId')
    } finally {
      await ctx.close()
    }
  })
})

describe('see-through main art replacement', () => {
  it('never records an old completed run after the main art is replaced and accepts it again after undo', async () => {
    const { ctx, seed } = await fixture(undefined)
    try {
      const original = await acceptBoardArt(ctx, seed)
      const { runId } = await insertCompletedDecomposeRun(ctx, seed, original.assetId)
      const replacement = await uploadArt(ctx, { r: 8, g: 16, b: 32 })
      const document = ctx.services.live2dDocuments.get(seed.documentIds.preparation)
      const replaced = ctx.services.live2dDocuments.applyEdit(
        document.id,
        {
          state: { ...document.state, boardArtAssetId: replacement.assetId },
          source: 'manual',
          editRunId: null
        },
        document.rowVersion,
        IDS
      )
      await ctx.services.live2dSeeThrough.reconcile()
      expect(ctx.services.live2dEditRuns.listForDocument(seed.documentIds.layers)).toEqual([])

      const undone = ctx.services.live2dDocuments.undo(document.id, replaced.rowVersion, IDS)
      expect(undone.state.boardArtAssetId).toBe(original.assetId)
      expect(undone.contentHash).toBe(hashCanonical(undone.state))
      await ctx.services.live2dSeeThrough.reconcile()
      const candidates = ctx.services.live2dEditRuns.listForDocument(seed.documentIds.layers)
      expect(candidates).toHaveLength(1)
      expect(candidates[0]?.agentRunId).toBe(runId)
      expect(candidates[0]?.context.boardArtAssetId).toBe(original.assetId)

      const redone = ctx.services.live2dDocuments.redo(document.id, undone.rowVersion, IDS)
      expect(redone.state.boardArtAssetId).toBe(replacement.assetId)
      expect(redone.contentHash).toBe(hashCanonical(redone.state))
    } finally {
      await ctx.close()
    }
  })

  it('marks a decompose candidate stale after the layers document changes', async () => {
    const { ctx, seed } = await fixture(undefined)
    try {
      const original = await acceptBoardArt(ctx, seed)
      await insertCompletedDecomposeRun(ctx, seed, original.assetId)
      await ctx.services.live2dSeeThrough.reconcile()
      const layers = ctx.services.live2dDocuments.get(seed.documentIds.layers)
      const edited = ctx.services.live2dDocuments.applyEdit(
        layers.id,
        { state: { ...layers.state, note: 'changed' }, source: 'manual', editRunId: null },
        layers.rowVersion,
        IDS
      )
      const listed = ctx.services.live2dEditRuns.listForDocument(seed.documentIds.layers)
      expect(listed[0]?.status).toBe('stale')
      const failure = thrownError(() =>
        ctx.services.live2dEditRuns.accept(layers.id, listed[0]!.id, edited.rowVersion, IDS)
      )
      expect(failure.code).toBe('LIVE2D_EDIT_RUN_STALE')
    } finally {
      await ctx.close()
    }
  })
})

describe('layering from preparation main art', () => {
  it('layers a generated board main art accepted from the preparation candidate', async () => {
    const { ctx, seed, worker } = await workerFixture(fixturePsdBytes())
    try {
      const main = await uploadArt(ctx, { r: 12, g: 34, b: 56 })
      await acceptBoardCandidate(ctx, seed, main.assetId)
      expect(ctx.services.live2dDocuments.get(seed.documentIds.preparation).state['boardArtAssetId']).toBe(
        main.assetId
      )
      const started = await startRun(ctx, seed, { providerMode: 'private_worker' }, 'board-generated-layers')
      const run = await terminalRun(ctx, started.agentRunId)
      expect(run.status).toBe('completed')
      const editRun = await waitFor(
        () => ctx.services.live2dEditRuns.listForDocument(seed.documentIds.layers)[0] ?? null
      )
      expect(editRun.context.boardArtAssetId).toBe(main.assetId)
      expect(worker.log.uploads[0]?.sha256).toBe(sha256Hex(main.bytes))
    } finally {
      await ctx.close()
      await worker.close()
    }
  })

  it('layers the main art generated after uploading a source artwork', async () => {
    const { ctx, seed, worker } = await workerFixture(fixturePsdBytes())
    try {
      const document = ctx.services.live2dDocuments.get(seed.documentIds.preparation)
      const boundary = 'source-upload-boundary'
      const payload = Buffer.concat([
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="source.png"\r\nContent-Type: image/png\r\n\r\n`
        ),
        await png(256, 384, { r: 40, g: 80, b: 120 }),
        Buffer.from(`\r\n--${boundary}--\r\n`)
      ])
      const uploaded = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/live2d-documents/${document.id}/preparation/source-uploads`,
        headers: {
          ...ctx.auth,
          'content-type': `multipart/form-data; boundary=${boundary}`,
          'if-match': String(document.rowVersion)
        },
        payload
      })
      expect(uploaded.statusCode).toBe(200)
      const main = await uploadArt(ctx, { r: 14, g: 36, b: 58 })
      await acceptBoardCandidate(ctx, seed, main.assetId)
      const started = await startRun(ctx, seed, { providerMode: 'private_worker' }, 'uploaded-source-layers')
      const run = await terminalRun(ctx, started.agentRunId)
      expect(run.status).toBe('completed')
      const editRun = await waitFor(
        () => ctx.services.live2dEditRuns.listForDocument(seed.documentIds.layers)[0] ?? null
      )
      expect(editRun.context.boardArtAssetId).toBe(main.assetId)
      expect(worker.log.uploads[0]?.sha256).toBe(sha256Hex(main.bytes))
    } finally {
      await ctx.close()
      await worker.close()
    }
  })
})

describe('historical consent audit records', () => {
  it('keeps a stored consentHash readable in the existing edit-run context', async () => {
    const { ctx, seed } = await fixture(undefined)
    try {
      const board = await acceptBoardArt(ctx, seed)
      const layers = ctx.services.live2dDocuments.get(seed.documentIds.layers)
      const payload = { candidate: {} }
      const definition = {
        definitionId: LIVE2D_LAYERS_DECOMPOSE_ID,
        definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
        proposalSchema: LIVE2D_LAYERS_DECOMPOSE_PROPOSAL_SCHEMA
      }
      const runId = insertCompletedProposalRun(ctx, layers.id, definition, layers.contentHash, payload)
      await ctx.services.live2dEditRuns.recordCandidate({
        agentRunId: runId,
        documentId: layers.id,
        definitionId: definition.definitionId,
        definitionVersion: definition.definitionVersion,
        baseRowVersion: layers.rowVersion,
        baseContentHash: layers.contentHash,
        intent: '旧 See-through 分解',
        operationSource: 'ai',
        proposalSchema: definition.proposalSchema,
        proposalHash: hashCanonical(payload),
        context: { boardArtAssetId: board.assetId, consentHash: 'c'.repeat(64) },
        candidateState: {},
        beforeAssetIds: [],
        afterAssetIds: [],
        evidence: {},
        ids: IDS
      })
      const [candidate] = ctx.services.live2dEditRuns.listForDocument(layers.id)
      expect(candidate?.context.consentHash).toBe('c'.repeat(64))
    } finally {
      await ctx.close()
    }
  })
})

async function rejectionOf(run: Promise<unknown>): Promise<AppError> {
  try {
    await run
  } catch (error) {
    if (error instanceof AppError) return error
    throw error
  }
  throw new Error('expected the call to reject')
}
