import { join } from 'node:path'
import { readFile } from 'node:fs/promises'
import { parsePsdBytes } from '../../../src/domains/live2d/layers/psd-parser'
import { describe, expect, it, vi } from 'vitest'
import {
  RIG_VALIDATE_TOOL_ID,
  createLive2DRigDocumentState,
  hashCanonical,
  isTerminalRunStatus,
  live2dLayerDocumentStateSchema,
  live2dRigAgentProposalSchema,
  live2dRigDocumentStateSchema,
  newId,
  type Live2DRigDocumentState,
  type RigOperation
} from '@agent2live/contracts'
import type { ChatProvider, ChatRequest, ChatResult, ChatToolCall } from '@agent2live/providers'
import { AppError } from '../../../src/platform/errors'
import {
  RIG_PREVIEW_PROPOSALS_TOOL_ID,
  RIG_READ_STATE_TOOL_ID
} from '../../../src/domains/live2d/rig/agent-tools'
import { LIVE2D_RIG_AGENT_DEFINITION_VERSION } from '../../../src/domains/live2d/rig/agent-definitions'
import type { RigPreviewAdapter } from '../../../src/domains/live2d/rig/preview-adapter'
import type { RequestIds } from '../../../src/platform/services/request-ids'
import { createTestApp, type TestApp } from '../../helpers/app'
import { png } from '../../helpers/files'
import { seedLive2DM0, type Live2DM0Seed } from '../../helpers/seed-live2d-m0'

const IDS: RequestIds = { requestId: 'rig-agent-ai', traceId: 'rig-agent-ai' }

const INTENT = '让左眼闭眼幅度更自然，并收紧头部摆动'

interface PreviewController extends RigPreviewAdapter {
  fail: boolean
  calls: number
  beforeAssetIds: string[]
  afterAssetIds: string[]
}

interface PreviewHolder {
  ctx: TestApp | null
}

function previewController(holder: PreviewHolder): PreviewController {
  const controller: PreviewController = {
    fail: false,
    calls: 0,
    beforeAssetIds: [],
    afterAssetIds: [],
    async render() {
      controller.calls += 1
      if (controller.fail) {
        throw new AppError('LIVE2D_BINDER_FAILED', { step: 'preview', reason: 'psd2live_unavailable' })
      }
      const ctx = holder.ctx
      if (ctx === null) throw new Error('rig preview is not bound to an app')
      const before = await ctx.services.assets.ingestGenerated({
        bytes: await png(64, 96, { r: 10, g: 10, b: 10 }),
        mimeType: 'image/png',
        sourceRef: 'rig-preview:before',
        modelRef: 'psd2live-preview'
      })
      const after = await ctx.services.assets.ingestGenerated({
        bytes: await png(64, 96, { r: 240, g: 240, b: 240 }),
        mimeType: 'image/png',
        sourceRef: 'rig-preview:after',
        modelRef: 'psd2live-preview'
      })
      controller.beforeAssetIds = [before.asset.id]
      controller.afterAssetIds = [after.asset.id]
      return {
        beforeAssetIds: [before.asset.id],
        afterAssetIds: [after.asset.id],
        previewUrls: ['https://psd2live.local/preview/after.png']
      }
    }
  }
  return controller
}

interface Fixture {
  ctx: TestApp
  seed: Live2DM0Seed
  documentId: string
  layerDocumentId: string
  projectVersionId: string
  rowVersion: number
  state: Live2DRigDocumentState
  stateHash: string
  layerContentHash: string
  targetPartIds: string[]
  intent: string
  preview: PreviewController
  operations: RigOperation[]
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

let providerSeq = 0

async function createChatConnection(ctx: TestApp): Promise<string> {
  providerSeq += 1
  const response = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/providers',
    headers: { ...ctx.auth, 'idempotency-key': `rig-agent-provider-${providerSeq}` },
    payload: {
      label: 'Rig agent chat',
      kind: 'chat',
      adapter: 'mock',
      capabilities: {
        schemaVersion: 'provider-capabilities/1',
        chat: { maxImages: 8, maxPromptChars: 20_000, supportsVision: true }
      }
    }
  })
  expect(response.statusCode).toBe(201)
  return response.json<{ id: string }>().id
}

async function rigTestApp(): Promise<TestApp> {
  const holder: PreviewHolder = { ctx: null }
  const app = await createTestApp({ rigPreview: previewController(holder) })
  holder.ctx = app
  return app
}

async function seedRigFixture(ctx: TestApp, preview: PreviewController): Promise<Fixture> {
  const seed = await seedLive2DM0(ctx)
  const upload = async (color: { r: number; g: number; b: number }, name: string) => {
    const result = await ctx.services.assets.ingestUpload({
      bytes: await png(64, 96, color),
      declaredMime: 'image/png',
      originalName: name,
      requestId: IDS.requestId,
      traceId: IDS.traceId
    })
    return result.asset.id
  }
  const body = await upload({ r: 20, g: 30, b: 40 }, 'body.png')
  const face = await upload({ r: 220, g: 190, b: 170 }, 'face.png')
  const eyes = await upload({ r: 70, g: 120, b: 210 }, 'eyes.png')
  const binding = await upload({ r: 250, g: 20, b: 20 }, 'binding-ready.png')
  const layers = live2dLayerDocumentStateSchema.parse({
    schema: 'live2d-layer-document/1',
    sourceKind: 'psd_import',
    width: 320,
    height: 480,
    bindingReadyPsdAssetId: binding,
    items: [
      ['l_body', 'body', body],
      ['l_face', 'face', face],
      ['l_eyes', 'eyes', eyes]
    ].map(([id, role, previewAssetId]) => ({
      id,
      name: id,
      role,
      bbox: [0, 0, 320, 480],
      visible: true,
      opacity: 1,
      blendMode: 'normal',
      previewAssetId,
      locked: false
    })),
    validation: { passed: true, blockers: [], warnings: [] }
  })
  const layerDocument = ctx.services.live2dDocuments.get(seed.documentIds.layers)
  const updatedLayers = ctx.services.live2dDocuments.applyEdit(
    layerDocument.id,
    { state: layers, source: 'manual', editRunId: null },
    layerDocument.rowVersion,
    IDS
  )
  const state = live2dRigDocumentStateSchema.parse({
    ...createLive2DRigDocumentState(),
    sourceLayerContentHash: updatedLayers.contentHash,
    needsRebind: false,
    parameters: [
      { id: 'p_angle_x', min: -30, max: 30, defaultValue: 0 },
      { id: 'p_eye_l', min: 0, max: 1, defaultValue: 1 }
    ],
    parts: [
      { id: 'part_head', layerIds: ['l_body', 'l_face'], parentId: null },
      { id: 'part_eyes', layerIds: ['l_eyes'], parentId: 'part_head' }
    ]
  })
  const rigDocument = ctx.services.live2dDocuments.get(seed.documentIds.rig)
  const updatedRig = ctx.services.live2dDocuments.applyEdit(
    rigDocument.id,
    { state, source: 'manual', editRunId: null },
    rigDocument.rowVersion,
    IDS
  )
  await createChatConnection(ctx)
  return {
    ctx,
    seed,
    documentId: updatedRig.id,
    layerDocumentId: updatedLayers.id,
    projectVersionId: seed.live2dProjectVersionId,
    rowVersion: updatedRig.rowVersion,
    state,
    stateHash: updatedRig.contentHash,
    layerContentHash: updatedLayers.contentHash,
    targetPartIds: ['part_eyes'],
    intent: INTENT,
    preview,
    operations: [
      { type: 'set_parameter', parameterId: 'p_eye_l', min: -1, max: 1, defaultValue: 0.4 },
      { type: 'set_part', partId: 'part_eyes', layerIds: ['l_eyes'], parentId: 'part_head' }
    ]
  }
}

function usage(inputTokens = 10, outputTokens = 10) {
  return { inputTokens, outputTokens }
}

function chatResult(text: string, toolCalls: ChatToolCall[] = [], tokens = usage()): ChatResult {
  return {
    text,
    model: 'fake-rig-chat',
    providerRequestId: null,
    usage: tokens,
    toolCalls
  }
}

function toolCall(id: string, name: string, args: unknown): ChatToolCall {
  return { id, name, argumentsJson: JSON.stringify(args) }
}

function toolMessages(request: ChatRequest): Array<{ text: string; value: Record<string, unknown> | null }> {
  return request.messages
    .filter((message) => message.role === 'tool' && typeof message.content === 'string')
    .map((message) => {
      const text = message.content as string
      let value: Record<string, unknown> | null = null
      try {
        const parsed = JSON.parse(text) as unknown
        value =
          parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null
      } catch {
        value = null
      }
      return { text, value }
    })
}

function installProvider(ctx: TestApp, generate: ChatGenerate): void {
  const provider: ChatProvider = {
    kind: 'chat',
    async generate(request, providerContext) {
      return generate(request, providerContext)
    }
  }
  vi.spyOn(ctx.services.providerRegistry, 'chat').mockResolvedValue(provider)
}

type ChatGenerate = (
  request: ChatRequest,
  context: { requestId: string; signal?: AbortSignal }
) => Promise<ChatResult> | ChatResult

function toolOutputAt(
  messages: Array<{ text: string; value: Record<string, unknown> | null }>,
  index: number
): Record<string, unknown> | null {
  const entry = messages[index]
  if (entry?.value?.ok !== true) return null
  const output = entry.value.output
  return output !== null && typeof output === 'object' && !Array.isArray(output)
    ? (output as Record<string, unknown>)
    : null
}

function previewAssetIdsFrom(
  messages: Array<{ text: string; value: Record<string, unknown> | null }>,
  index: number
): string[] {
  const output = toolOutputAt(messages, index)
  if (output === null) return []
  const before = Array.isArray(output.beforeAssetIds)
    ? output.beforeAssetIds.filter((item): item is string => typeof item === 'string')
    : []
  const after = Array.isArray(output.afterAssetIds)
    ? output.afterAssetIds.filter((item): item is string => typeof item === 'string')
    : []
  return [...before, ...after]
}

function rigProposalText(
  fixture: Fixture,
  operations = fixture.operations,
  previewAssetIds: string[] = []
): string {
  return JSON.stringify({
    intent: fixture.intent,
    operations,
    evidence: { summary: '已生成类型化绑定操作', previewAssetIds }
  })
}

function rigEditGenerate(fixture: Fixture): ChatGenerate {
  let seq = 0
  return (request) => {
    const messages = toolMessages(request)
    if (messages.length === 0) {
      seq += 1
      return chatResult('', [
        toolCall(`edit-${seq}`, RIG_READ_STATE_TOOL_ID, { documentId: fixture.documentId })
      ])
    }
    if (messages.length === 1) {
      seq += 1
      return chatResult('', [
        toolCall(`edit-${seq}`, RIG_VALIDATE_TOOL_ID, {
          documentId: fixture.documentId,
          operations: fixture.operations
        })
      ])
    }
    if (messages.length === 2) {
      seq += 1
      return chatResult('', [
        toolCall(`edit-${seq}`, RIG_PREVIEW_PROPOSALS_TOOL_ID, {
          documentId: fixture.documentId,
          operations: fixture.operations
        })
      ])
    }
    return chatResult(rigProposalText(fixture, fixture.operations, previewAssetIdsFrom(messages, 2)))
  }
}

function rigRecoveryGenerate(fixture: Fixture): ChatGenerate {
  let seq = 0
  return (request) => {
    const messages = toolMessages(request)
    if (messages.length === 0) {
      seq += 1
      return chatResult('', [
        toolCall(`recover-${seq}`, RIG_VALIDATE_TOOL_ID, {
          documentId: fixture.documentId,
          operations: [{ type: 'set_binder_state', needsRebind: false }]
        })
      ])
    }
    if (messages.length === 1) {
      seq += 1
      return chatResult('', [
        toolCall(`recover-${seq}`, RIG_VALIDATE_TOOL_ID, {
          documentId: fixture.documentId,
          operations: fixture.operations
        })
      ])
    }
    if (messages.length === 2) {
      seq += 1
      return chatResult('', [
        toolCall(`recover-${seq}`, RIG_PREVIEW_PROPOSALS_TOOL_ID, {
          documentId: fixture.documentId,
          operations: fixture.operations
        })
      ])
    }
    return chatResult(rigProposalText(fixture, fixture.operations, previewAssetIdsFrom(messages, 2)))
  }
}

function emptyRigProposalGenerate(fixture: Fixture): ChatGenerate {
  return () => chatResult(rigProposalText(fixture, [], []))
}

async function startViaRoute(
  fixture: Fixture,
  key: string,
  expectedDocumentRowVersion = fixture.rowVersion
): Promise<{ statusCode: number; agentRunId: string }> {
  const response = await fixture.ctx.app.inject({
    method: 'POST',
    url: `/api/v1/live2d-documents/${fixture.documentId}/rig-agent-runs`,
    headers: { ...fixture.ctx.auth, 'idempotency-key': key },
    payload: {
      intent: fixture.intent,
      targetPartIds: fixture.targetPartIds,
      expectedDocumentRowVersion
    }
  })
  return {
    statusCode: response.statusCode,
    ...(response.statusCode === 202 ? response.json<{ agentRunId: string }>() : { agentRunId: '' })
  }
}

async function terminalRun(ctx: TestApp, runId: string) {
  return waitFor(async () => {
    const run = await ctx.services.agent.harness.getRun(runId)
    return run !== null && isTerminalRunStatus(run.status) ? run : null
  })
}

interface InsertRunInput {
  fixture: Fixture
  proposal: Record<string, unknown>
  baseContentHash?: string
}

function insertCompletedRun(input: InsertRunInput): string {
  const { fixture } = input
  const runId = newId('agentRun')
  const sessionId = newId('agentSession')
  const now = fixture.ctx.clock.now()
  const context = {
    projectVersionId: fixture.projectVersionId,
    documentId: fixture.documentId,
    documentKind: 'rig',
    intent: fixture.intent,
    targetPartIds: fixture.targetPartIds,
    baseRowVersion: fixture.rowVersion,
    baseContentHash: input.baseContentHash ?? fixture.stateHash
  }
  fixture.ctx.db.prepare('insert into agent_sessions (id, created_at) values (?, ?)').run(sessionId, now)
  fixture.ctx.db
    .prepare(
      `insert into agent_runs
       (id, session_id, parent_run_id, definition_id, definition_version, scope_kind, scope_id,
        status, input_hash, context_json, provider_connection_id, provider_model_id, idempotency_key,
        output_json, error_code, created_at, finished_at)
       values (?, ?, null, 'live2d.rig.optimize', ?, 'live2dDocument', ?, 'completed', ?, ?, null, null, ?, ?, null, ?, ?)`
    )
    .run(
      runId,
      sessionId,
      LIVE2D_RIG_AGENT_DEFINITION_VERSION,
      fixture.documentId,
      hashCanonical({ run: runId }),
      JSON.stringify({
        input: context,
        baseHashes: { live2dDocument: input.baseContentHash ?? fixture.stateHash },
        snapshotRef: null
      }),
      `idem-${runId}`,
      JSON.stringify({
        kind: 'proposal',
        proposalSchema: 'live2d-rig-agent-proposal/1',
        proposalHash: hashCanonical(input.proposal),
        payload: input.proposal
      }),
      now,
      now
    )
  return runId
}

function proposal(fixture: Fixture, operations = fixture.operations): Record<string, unknown> {
  return {
    intent: fixture.intent,
    operations,
    evidence: { summary: '插入的绑定候选' }
  }
}

async function rejectedCode(run: () => Promise<unknown>): Promise<string> {
  try {
    await run()
  } catch (error) {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' ? code : 'UNKNOWN'
  }
  throw new Error('expected the call to reject')
}

async function assertRigSingleAgentEvents(app: TestApp, runId: string): Promise<void> {
  const events = await app.services.agent.store.readEvents(runId, 0)
  const proposalEvents = events.filter((event) => event.kind === 'proposal')
  expect(proposalEvents).toHaveLength(1)
  const payload = (proposalEvents[0]?.payload as { payload?: unknown } | undefined)?.payload
  expect(live2dRigAgentProposalSchema.safeParse(payload).success).toBe(true)
  const requestedTools = events
    .filter((event) => event.kind === 'tool.call.requested')
    .map((event) => (event.payload as { call?: { name?: string } }).call?.name ?? '')
  expect(requestedTools).toEqual(
    expect.arrayContaining([RIG_READ_STATE_TOOL_ID, RIG_VALIDATE_TOOL_ID, RIG_PREVIEW_PROPOSALS_TOOL_ID])
  )
  expect(events.some((event) => event.kind === 'pipeline.stage.completed')).toBe(false)
  expect(await app.services.agent.store.listChildRuns(runId)).toHaveLength(0)
}

describe('live2d rig optimize runtime', () => {
  it('runs the single-agent tool loop and records exactly one AI candidate', async () => {
    const app = await rigTestApp()
    const fixture = await seedRigFixture(app, app.services.live2dRigPreview as PreviewController)
    installProvider(app, rigEditGenerate(fixture))
    try {
      const stale = await startViaRoute(fixture, 'rig-agent-stale-row', 99)
      expect(stale.statusCode).toBe(409)
      expect(stale.agentRunId).toBe('')

      const foreign = await app.app.inject({
        method: 'POST',
        url: `/api/v1/live2d-documents/${fixture.documentId}/rig-agent-runs`,
        headers: { ...app.auth, 'idempotency-key': 'rig-agent-foreign-target' },
        payload: {
          intent: fixture.intent,
          targetPartIds: ['part_missing'],
          expectedDocumentRowVersion: fixture.rowVersion
        }
      })
      expect(foreign.statusCode).toBe(400)
      expect(foreign.json<{ error: { code: string } }>().error.code).toBe('REQUEST_INVALID')

      const started = await startViaRoute(fixture, 'rig-agent-success')
      expect(started.statusCode).toBe(202)
      expect(started.agentRunId).toMatch(/^arun_/)
      const replay = await startViaRoute(fixture, 'rig-agent-success')
      expect(replay.agentRunId).toBe(started.agentRunId)

      const settled = await terminalRun(app, started.agentRunId)
      expect(settled.status).toBe('completed')
      const candidate = await waitFor(() => app.services.live2dEditRuns.findByAgentRunId(started.agentRunId))
      expect(candidate).toMatchObject({
        agentRunId: started.agentRunId,
        documentId: fixture.documentId,
        operationSource: 'ai',
        status: 'preview_ready',
        proposalSchema: 'live2d-rig-agent-proposal/1',
        intent: fixture.intent
      })
      expect(candidate.beforeAssetIds).toHaveLength(1)
      expect(candidate.afterAssetIds).toHaveLength(1)
      expect(candidate.evidence).toMatchObject({
        previewUrls: ['https://psd2live.local/preview/after.png'],
        binder: { needsRebind: false, sourceLayerContentHash: fixture.layerContentHash }
      })
      const candidateState = live2dRigDocumentStateSchema.parse(candidate.candidateState)
      expect(candidateState.parameters.find((parameter) => parameter.id === 'p_eye_l')).toEqual({
        id: 'p_eye_l',
        min: -1,
        max: 1,
        defaultValue: 0.4
      })
      expect(candidateState.validation.passed).toBe(true)

      const untouched = app.services.live2dDocuments.get(fixture.documentId)
      expect(untouched.contentHash).toBe(fixture.stateHash)
      expect(untouched.rowVersion).toBe(fixture.rowVersion)

      await assertRigSingleAgentEvents(app, started.agentRunId)

      const listed = await app.app.inject({
        method: 'GET',
        url: `/api/v1/live2d-documents/${fixture.documentId}/rig-agent-runs`,
        headers: app.auth
      })
      expect(listed.statusCode).toBe(200)
      expect(listed.json<{ items: Array<{ id: string }> }>().items).toMatchObject([{ id: candidate.id }])

      const accepted = app.services.live2dEditRuns.accept(
        fixture.documentId,
        candidate.id,
        untouched.rowVersion,
        IDS
      )
      expect(accepted.state).toEqual(candidate.candidateState)
      const aiOperations = app.services.live2dDocuments
        .listOperations(fixture.documentId)
        .filter((operation) => operation.source === 'ai')
      expect(aiOperations).toHaveLength(1)
      expect(aiOperations[0]).toMatchObject({ status: 'applied' })
    } finally {
      await app.close()
    }
  })

  it('cancels an interrupted run without recording a candidate', async () => {
    const ctx = await rigTestApp()
    const fixture = await seedRigFixture(ctx, ctx.services.live2dRigPreview as PreviewController)
    let started!: () => void
    const blocked = new Promise<void>((resolve) => {
      started = resolve
    })
    installProvider(ctx, (_request, context) => {
      started()
      return new Promise<ChatResult>((_resolve, reject) => {
        const onAbort = () => reject(new Error('aborted'))
        if (context.signal?.aborted === true) {
          onAbort()
          return
        }
        context.signal?.addEventListener('abort', onAbort, { once: true })
      })
    })
    try {
      const run = await startViaRoute(fixture, 'rig-agent-cancel')
      await blocked
      await ctx.services.agent.harness.interrupt(run.agentRunId)
      const settled = await terminalRun(ctx, run.agentRunId)
      expect(settled.status).toBe('cancelled')
      expect(ctx.services.live2dEditRuns.findByAgentRunId(run.agentRunId)).toBeNull()
    } finally {
      await ctx.close()
    }
  })

  it('rejects foreign layer ids and unsupported operations before recording a candidate', async () => {
    const ctx = await rigTestApp()
    const fixture = await seedRigFixture(ctx, ctx.services.live2dRigPreview as PreviewController)
    try {
      const foreign = insertCompletedRun({
        fixture,
        proposal: proposal(fixture, [{ type: 'set_part', partId: 'part_eyes', layerIds: ['l_foreign'] }])
      })
      const unsupported = insertCompletedRun({
        fixture,
        proposal: proposal(fixture, [
          { type: 'explode_part', partId: 'part_eyes' } as unknown as RigOperation
        ])
      })
      const binding = insertCompletedRun({
        fixture,
        proposal: proposal(fixture, [{ type: 'set_binder_state', needsRebind: false }])
      })
      await ctx.services.live2dRigAgent.reconcile()
      expect(ctx.services.live2dEditRuns.findByAgentRunId(foreign)).toBeNull()
      expect(ctx.services.live2dEditRuns.findByAgentRunId(unsupported)).toBeNull()
      expect(ctx.services.live2dEditRuns.findByAgentRunId(binding)).toBeNull()
      expect(ctx.services.live2dEditRuns.listForDocument(fixture.documentId)).toEqual([])
      expect((ctx.services.live2dRigPreview as PreviewController).calls).toBe(0)
    } finally {
      await ctx.close()
    }
  })

  it('starts a whole-document run without target parts and records a candidate', async () => {
    const ctx = await rigTestApp()
    const fixture = await seedRigFixture(ctx, ctx.services.live2dRigPreview as PreviewController)
    const wholeDocument = { ...fixture, targetPartIds: [] }
    installProvider(ctx, rigEditGenerate(wholeDocument))
    try {
      const started = await startViaRoute(wholeDocument, 'rig-agent-no-targets')
      expect(started.statusCode).toBe(202)
      const settled = await terminalRun(ctx, started.agentRunId)
      expect(settled.status).toBe('completed')
      const candidate = await waitFor(() => ctx.services.live2dEditRuns.findByAgentRunId(started.agentRunId))
      expect(candidate.status).toBe('preview_ready')
    } finally {
      await ctx.close()
    }
  })

  it('finalizes a run without target parts into a part hierarchy candidate', async () => {
    const ctx = await rigTestApp()
    const fixture = await seedRigFixture(ctx, ctx.services.live2dRigPreview as PreviewController)
    try {
      const wholeDocument = { ...fixture, targetPartIds: [] }
      const boot = insertCompletedRun({
        fixture: wholeDocument,
        proposal: proposal(wholeDocument, [
          { type: 'add_parameter', parameter: { id: 'p_boot', min: 0, max: 1, defaultValue: 0 } },
          { type: 'add_part', part: { id: 'part_boot', layerIds: ['l_body'], parentId: null } },
          {
            type: 'add_part',
            part: { id: 'part_boot_face', layerIds: ['l_face'], parentId: 'part_boot' }
          }
        ])
      })
      await ctx.services.live2dRigAgent.reconcile()
      const candidate = await waitFor(() => ctx.services.live2dEditRuns.findByAgentRunId(boot))
      expect(candidate.status).toBe('preview_ready')
      const candidateState = live2dRigDocumentStateSchema.parse(candidate.candidateState)
      expect(candidateState.parts.map((part) => part.id)).toEqual(
        expect.arrayContaining(['part_boot', 'part_boot_face'])
      )
      expect(candidateState.parameters.map((parameter) => parameter.id)).toContain('p_boot')
    } finally {
      await ctx.close()
    }
  })

  it('skips a completed run whose frozen base no longer matches the document', async () => {
    const ctx = await rigTestApp()
    const fixture = await seedRigFixture(ctx, ctx.services.live2dRigPreview as PreviewController)
    try {
      const stale = insertCompletedRun({
        fixture,
        proposal: proposal(fixture),
        baseContentHash: 'f'.repeat(64)
      })
      await ctx.services.live2dRigAgent.reconcile()
      expect(ctx.services.live2dEditRuns.findByAgentRunId(stale)).toBeNull()
      expect((ctx.services.live2dRigPreview as PreviewController).calls).toBe(0)
    } finally {
      await ctx.close()
    }
  })

  it('leaves the document unchanged when the preview fails and retries on reconcile', async () => {
    const service = await rigTestApp()
    const controller = service.services.live2dRigPreview as PreviewController
    const fixture = await seedRigFixture(service, controller)
    controller.fail = true
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const runId = insertCompletedRun({ fixture, proposal: proposal(fixture) })
      await service.services.live2dRigAgent.reconcile()
      expect(service.services.live2dEditRuns.findByAgentRunId(runId)).toBeNull()
      const untouched = service.services.live2dDocuments.get(fixture.documentId)
      expect(untouched.contentHash).toBe(fixture.stateHash)
      expect(untouched.rowVersion).toBe(fixture.rowVersion)
      expect(controller.calls).toBe(1)

      controller.fail = false
      await service.services.live2dRigAgent.reconcile()
      const candidate = await waitFor(() => service.services.live2dEditRuns.findByAgentRunId(runId))
      expect(candidate.afterAssetIds).toHaveLength(1)
    } finally {
      errorSpy.mockRestore()
      await service.close()
    }
  })

  it('rejects a candidate without touching the document', async () => {
    const ctx = await rigTestApp()
    const fixture = await seedRigFixture(ctx, ctx.services.live2dRigPreview as PreviewController)
    try {
      const runId = insertCompletedRun({ fixture, proposal: proposal(fixture) })
      await ctx.services.live2dRigAgent.reconcile()
      const candidate = await waitFor(() => ctx.services.live2dEditRuns.findByAgentRunId(runId))
      const rejected = ctx.services.live2dEditRuns.reject(fixture.documentId, candidate.id, IDS)
      expect(rejected.status).toBe('rejected')
      const untouched = ctx.services.live2dDocuments.get(fixture.documentId)
      expect(untouched.contentHash).toBe(fixture.stateHash)
      expect(untouched.rowVersion).toBe(fixture.rowVersion)
      expect(
        ctx.services.live2dDocuments
          .listOperations(fixture.documentId)
          .filter((operation) => operation.source === 'ai')
      ).toEqual([])
    } finally {
      await ctx.close()
    }
  })
})

describe('live2d rig start validation', () => {
  it('refuses documents that are not rig documents', async () => {
    const ctx = await rigTestApp()
    const fixture = await seedRigFixture(ctx, ctx.services.live2dRigPreview as PreviewController)
    try {
      const response = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/live2d-documents/${fixture.layerDocumentId}/rig-agent-runs`,
        headers: { ...ctx.auth, 'idempotency-key': 'rig-agent-wrong-document' },
        payload: {
          intent: fixture.intent,
          targetPartIds: fixture.targetPartIds,
          expectedDocumentRowVersion: 1
        }
      })
      expect(response.statusCode).toBe(400)
      expect(response.json<{ error: { code: string } }>().error.code).toBe('REQUEST_INVALID')
    } finally {
      await ctx.close()
    }
  })

  it('rejects starting when the rig preview capability is unavailable', async () => {
    const ctx = await rigTestApp()
    const fixture = await seedRigFixture(ctx, ctx.services.live2dRigPreview as PreviewController)
    const controller = ctx.services.live2dRigPreview as PreviewController
    controller.availability = async () => ({ available: false, reason: 'preview_unsupported' })
    try {
      const response = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/live2d-documents/${fixture.documentId}/rig-agent-runs`,
        headers: { ...ctx.auth, 'idempotency-key': 'rig-agent-preview-unavailable' },
        payload: {
          intent: fixture.intent,
          targetPartIds: fixture.targetPartIds,
          expectedDocumentRowVersion: fixture.rowVersion
        }
      })
      expect(response.statusCode).toBe(503)
      expect(response.json<{ error: { code: string; details: { reason: string } } }>().error).toMatchObject({
        code: 'LIVE2D_BINDER_UNAVAILABLE',
        details: { reason: 'preview_unsupported' }
      })
    } finally {
      await ctx.close()
    }
  })

  it('requires a configured chat provider', async () => {
    const ctx = await rigTestApp()
    const fixture = await seedRigFixture(ctx, ctx.services.live2dRigPreview as PreviewController)
    try {
      ctx.db.prepare('update provider_connections set enabled = 0').run()
      const code = await rejectedCode(async () =>
        ctx.services.live2dRigAgent.start(
          fixture.documentId,
          {
            intent: fixture.intent,
            targetPartIds: fixture.targetPartIds,
            expectedDocumentRowVersion: fixture.rowVersion
          },
          'rig-agent-no-provider'
        )
      )
      expect(code).toBe('PROVIDER_NOT_CONFIGURED')
    } finally {
      await ctx.close()
    }
  })
})

describe('live2d rig optimize single-agent edge cases', () => {
  it('aborts a runaway tool loop at the token budget boundary', async () => {
    const ctx = await rigTestApp()
    const fixture = await seedRigFixture(ctx, ctx.services.live2dRigPreview as PreviewController)
    let seq = 0
    installProvider(ctx, () => {
      seq += 1
      return chatResult(
        '',
        [toolCall(`budget-${seq}`, RIG_READ_STATE_TOOL_ID, { documentId: fixture.documentId })],
        // Aggregate spend fixture; keep input usage independent of context-window calibration.
        usage(10, 300_000)
      )
    })
    try {
      const started = await startViaRoute(fixture, 'rig-agent-budget')
      const settled = await terminalRun(ctx, started.agentRunId)
      expect(settled.status).toBe('failed')
      expect(settled.errorCode).toBe('AGENT_BUDGET_TOKENS')
      expect(ctx.services.live2dEditRuns.findByAgentRunId(started.agentRunId)).toBeNull()
    } finally {
      await ctx.close()
    }
  })

  it('recovers from a blocked rig.validate result within the same run', async () => {
    const ctx = await rigTestApp()
    const fixture = await seedRigFixture(ctx, ctx.services.live2dRigPreview as PreviewController)
    const requests: ChatRequest[] = []
    const generate = rigRecoveryGenerate(fixture)
    installProvider(ctx, (request, context) => {
      requests.push(request)
      return generate(request, context)
    })
    try {
      const started = await startViaRoute(fixture, 'rig-agent-validation-recovery')
      const settled = await terminalRun(ctx, started.agentRunId)
      expect(settled.status).toBe('completed')
      const candidate = await waitFor(() => ctx.services.live2dEditRuns.findByAgentRunId(started.agentRunId))
      expect(candidate.status).toBe('preview_ready')
      const events = await ctx.services.agent.store.readEvents(started.agentRunId, 0)
      const validateResults = events
        .filter((event) => event.kind === 'tool.result')
        .map((event) => JSON.stringify(event.payload))
        .filter((payload) => payload.includes('live2d-rig-validation/1'))
      expect(validateResults.some((payload) => payload.includes('RIG_BINDING_OP_DENIED'))).toBe(true)
      expect(validateResults.some((payload) => payload.includes('"ok":true'))).toBe(true)
      expect(
        requests.some((request) => JSON.stringify(request.messages).includes('RIG_BINDING_OP_DENIED'))
      ).toBe(true)
      expect(await ctx.services.agent.store.listChildRuns(started.agentRunId)).toHaveLength(0)
    } finally {
      await ctx.close()
    }
  })
})

async function bindSmokeProject(ctx: TestApp) {
  const fixture = await seedRigFixture(ctx, ctx.services.live2dRigPreview as PreviewController)
  const { live2dDocuments: docs } = ctx.services
  const psd = await ctx.services.live2dPsdAssets.ingest({
    bytes: await readFile(process.env.AGENT2LIVE_RIG_SMOKE_PSD!),
    originalName: 'test.psd'
  })
  const layers = docs.get(fixture.layerDocumentId)
  docs.patch(
    layers.id,
    { state: { ...layers.state, bindingReadyPsdAssetId: psd.id } },
    layers.rowVersion,
    IDS
  )
  const id = fixture.documentId
  const response = await ctx.app.inject({
    method: 'POST',
    url: '/api/v1/live2d-documents/' + id + '/bind',
    headers: { ...ctx.auth, 'if-match': String(docs.get(id).rowVersion) }
  })
  expect(response.statusCode, response.body).toBe(200)
  const bound = docs.get(id)
  const state = live2dRigDocumentStateSchema.parse(bound.state)
  expect(state.psd2live?.sha256).toHaveLength(64)
  expect(state.deformers.some((d) => d['target'] === 'warp:DeformBodyXY')).toBe(true)
  expect(() => docs.patch(id, { state }, bound.rowVersion, IDS)).toThrow('REQUEST_INVALID')
  return { fixture, psd, id, bound, state }
}
// Uses a deterministic chat provider, but real MCP processes, images, archives and CLI export.
it.skipIf(!process.env.AGENT2LIVE_RIG_SMOKE_PSD)(
  'binds, previews, accepts and builds a real PSD2Live project',
  async () => {
    const ctx = await createTestApp({ psdParse: async (input) => parsePsdBytes({ bytes: input.bytes }) })
    try {
      const { fixture, psd, id, bound, state } = await bindSmokeProject(ctx)
      const { live2dDocuments: docs, live2dEditRuns: edits } = ctx.services
      fixture.rowVersion = bound.rowVersion
      fixture.targetPartIds = []
      fixture.operations = [
        { type: 'add_parameter', parameter: { id: 'ParamTest', min: -1, max: 1, defaultValue: 0 } },
        { type: 'set_parameter', parameterId: 'ParamTest', min: -2 },
        {
          type: 'translate_axis',
          parameterId: 'ParamTest',
          target: 'warp:DeformBodyXY',
          value: 1,
          delta: [0.04, 0]
        }
      ]
      installProvider(ctx, rigEditGenerate(fixture))
      const started = await startViaRoute(fixture, 'rig-real-project')
      expect(started.statusCode).toBe(202)
      const candidate = await waitFor(() => edits.findByAgentRunId(started.agentRunId), 60000)
      await assertRigSingleAgentEvents(ctx, started.agentRunId)
      expect(candidate.beforeAssetIds).toHaveLength(1)
      expect(candidate.afterAssetIds).toHaveLength(1)
      expect(ctx.services.assets.getAsset(candidate.beforeAssetIds[0]!).sha256).not.toBe(
        ctx.services.assets.getAsset(candidate.afterAssetIds[0]!).sha256
      )
      expect(docs.get(id).contentHash).toBe(bound.contentHash)
      const accepted = edits.accept(id, candidate.id, bound.rowVersion, IDS)
      const modified = live2dRigDocumentStateSchema.parse(accepted.state)
      expect(modified.psd2live?.sha256).not.toBe(state.psd2live!.sha256)
      expect(modified.parameters.find((p) => p.id === 'ParamTest')?.min).toBe(-2)
      const undone = docs.undo(id, accepted.rowVersion, IDS)
      expect(undone.contentHash).toBe(bound.contentHash)
      expect(docs.redo(id, undone.rowVersion, IDS).contentHash).toBe(accepted.contentHash)
      ctx.db
        .prepare("update live2d_project_versions set stage='rig' where id=?")
        .run(fixture.projectVersionId)
      const build = await ctx.services.live2dBuildJobs.start(
        fixture.projectVersionId,
        {
          bindingReadyPsdAssetId: psd.id,
          canvasTransform: { scale: 1, offsetX: 0, offsetY: 0, rotationDeg: 0 }
        },
        'build-real-rig',
        IDS
      )
      await ctx.services.jobs.tick()
      const completed = ctx.services.live2dBuilds.get(build.buildId)
      expect(completed.status, JSON.stringify(completed.stageValidation)).toBe('validation_pending')
      expect(completed.rigState).toEqual(modified)
      const output = join(ctx.dataDir, 'live2d-builds', build.buildId, 'export')
      expect(await readFile(join(output, 'input.cdi3.json'), 'utf8')).toContain('ParamTest')
      await verifySecondPreview(ctx, fixture, modified)
      expect(docs.get(id).contentHash).toBe(accepted.contentHash)
    } finally {
      await ctx.close()
    }
  },
  180000
)

describe('PSD2Live project archives', () => {
  it('binds a legacy rig once and protects the saved project from stale and manual writes', async () => {
    const ctx = await rigTestApp()
    try {
      const fixture = await seedRigFixture(ctx, ctx.services.live2dRigPreview as PreviewController)
      const project = { sha256: 'a'.repeat(64), version: '3.4.0' }
      const bind = vi.fn(async () => ({ ...fixture.state, psd2live: project }))
      ctx.services.live2dRigPreview.bind = bind
      const docs = ctx.services.live2dDocuments
      const request = () =>
        ctx.app.inject({
          method: 'POST',
          url: '/api/v1/live2d-documents/' + fixture.documentId + '/bind',
          headers: { ...ctx.auth, 'if-match': String(fixture.rowVersion) }
        })
      const response = await request()
      expect(response.statusCode).toBe(200)
      const saved = docs.get(fixture.documentId)
      expect(saved.state.psd2live).toEqual(project)
      expect((await request()).body).toContain('ROW_VERSION_CONFLICT')
      expect(bind).toHaveBeenCalledTimes(1)
      expect(() => docs.patch(saved.id, { state: fixture.state }, saved.rowVersion, IDS)).toThrow()
      expect(docs.get(saved.id).contentHash).toBe(saved.contentHash)
    } finally {
      await ctx.close()
    }
  })
})

async function verifySecondPreview(ctx: TestApp, fixture: Fixture, state: Live2DRigDocumentState) {
  const input = {
    runId: 'second-pass',
    documentId: fixture.documentId,
    projectVersionId: fixture.projectVersionId,
    state,
    operations: [{ type: 'set_parameter', parameterId: 'ParamTest', max: 2 }] as const,
    signal: AbortSignal.timeout(60000)
  }
  const preview = await ctx.services.live2dRigPreview.render({ ...input, previewOnly: true })
  expect(preview.candidateState?.parameters.find((p) => p.id === 'ParamTest')).toMatchObject({
    min: -2,
    max: 2
  })
  const hash = preview.candidateState!.psd2live!.sha256
  expect(ctx.services.blobs.listHashes()).not.toContain(hash)
  const final = await ctx.services.live2dRigPreview.render(input)
  expect(final).toEqual(preview)
  expect(ctx.services.blobs.listHashes()).toContain(hash)
}

it('discards the binding result if the source layers change during import', async () => {
  const ctx = await rigTestApp()
  try {
    const fixture = await seedRigFixture(ctx, ctx.services.live2dRigPreview as PreviewController)
    const docs = ctx.services.live2dDocuments
    ctx.services.live2dRigPreview.bind = async () => {
      const layer = docs.get(fixture.layerDocumentId)
      const state = live2dLayerDocumentStateSchema.parse(layer.state)
      state.items[0]!.visible = false
      docs.applyEdit(layer.id, { state, source: 'manual', editRunId: null }, layer.rowVersion, IDS)
      return { ...fixture.state, psd2live: { sha256: 'b'.repeat(64), version: '3.4.0' } }
    }
    const response = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/live2d-documents/' + fixture.documentId + '/bind',
      headers: { ...ctx.auth, 'if-match': String(fixture.rowVersion) }
    })
    expect(response.body).toContain('ROW_VERSION_CONFLICT')
    expect(docs.get(fixture.documentId).state.psd2live).toBeUndefined()
  } finally {
    await ctx.close()
  }
})

// The fixture has two garment meshes driven by the torso and hair driven by the head.
it.skipIf(!process.env.AGENT2LIVE_RIG_SMOKE_PSD || process.env.AGENT2LIVE_MESH_SMOKE !== '1')(
  'reparents multiple meshes through the assistant and retains their shared motion after reopening',
  async () => {
    const ctx = await createTestApp({ psdParse: async (input) => parsePsdBytes({ bytes: input.bytes }) })
    try {
      const { fixture, id, bound, state, psd } = await bindSmokeProject(ctx)
      const { live2dDocuments: docs, live2dEditRuns: edits, live2dRigPreview: preview } = ctx.services
      const targets = ['mesh:ArtMeshTopwear', 'mesh:ArtMeshBottomwear']
      const parent = 'warp:DeformHeadContainer'
      const inspect = (hash: string) => preview.readMeshes!(hash, AbortSignal.timeout(45000))
      const before = await inspect(state.psd2live!.sha256)
      expect(before.find((m) => m.target === targets[0])?.bounds).toHaveLength(4)
      expect(before.find((m) => m.target === targets[0])?.parent).toBe('warp:DeformBodyZBreath')
      fixture.rowVersion = bound.rowVersion
      fixture.targetPartIds = []
      fixture.operations = [{ type: 'bind_mesh', targets, parent }]
      const generate = rigEditGenerate(fixture)
      let assistantSawMeshes = false
      installProvider(ctx, (request, context) => {
        if (toolMessages(request).length === 1)
          assistantSawMeshes = JSON.stringify(toolMessages(request)).includes('mesh:ArtMeshTopwear')
        return generate(request, context)
      })
      const started = await startViaRoute(fixture, 'rig-real-mesh')
      expect(started.statusCode).toBe(202)
      const candidate = await waitFor(() => edits.findByAgentRunId(started.agentRunId), 60000)
      expect(assistantSawMeshes).toBe(true)
      expect(candidate.beforeAssetIds).toHaveLength(2)
      expect(candidate.afterAssetIds).toHaveLength(2)
      const imageHash = (id: string) => ctx.services.assets.getAsset(id).sha256
      expect(imageHash(candidate.beforeAssetIds[1]!)).not.toBe(imageHash(candidate.afterAssetIds[1]!))
      expect(docs.get(id).contentHash).toBe(bound.contentHash)
      const accepted = edits.accept(id, candidate.id, bound.rowVersion, IDS)
      const modified = live2dRigDocumentStateSchema.parse(accepted.state)
      const after = await inspect(modified.psd2live!.sha256)
      for (const mesh of before) {
        expect(after.find((m) => m.target === mesh.target)?.parent).toBe(
          targets.includes(mesh.target) ? parent : mesh.parent
        )
      }
      ctx.db
        .prepare("update live2d_project_versions set stage='rig' where id=?")
        .run(fixture.projectVersionId)
      const build = await ctx.services.live2dBuildJobs.start(
        fixture.projectVersionId,
        {
          bindingReadyPsdAssetId: psd.id,
          canvasTransform: { scale: 1, offsetX: 0, offsetY: 0, rotationDeg: 0 }
        },
        'build-linked-model',
        IDS
      )
      await ctx.services.jobs.tick()
      expect(ctx.services.live2dBuilds.get(build.buildId).status).toBe('validation_pending')
      expect(docs.undo(id, accepted.rowVersion, IDS).contentHash).toBe(bound.contentHash)
    } finally {
      await ctx.close()
    }
  },
  180000
)

describe('binding review after a completed conversation', () => {
  it('restores a paraphrased proposal once, preserves the original intent and waits for explicit acceptance', async () => {
    const ctx = await rigTestApp()
    try {
      const fixture = await seedRigFixture(ctx, ctx.services.live2dRigPreview as PreviewController)
      const output = { ...proposal(fixture), intent: '收紧头部摆动并使左眼闭眼更自然' }
      const runId = insertCompletedRun({ fixture, proposal: output })
      const { live2dRigAgent: agent, live2dEditRuns: edits, live2dDocuments: docs } = ctx.services
      await agent.reconcile()
      await agent.reconcile()
      const [pending] = agent.listCandidates(fixture.documentId)
      expect(pending).toMatchObject({
        agentRunId: runId,
        status: 'preview_ready',
        intent: fixture.intent,
        proposalHash: hashCanonical(output)
      })
      expect(fixture.preview.calls).toBe(1)
      expect(docs.get(fixture.documentId).rowVersion).toBe(fixture.rowVersion)
      const accepted = edits.accept(fixture.documentId, pending!.id, fixture.rowVersion, IDS)
      expect(accepted.state).toEqual(pending!.candidateState)
    } finally {
      await ctx.close()
    }
  })

  it('does not revive a proposal after undo restores the same content at a newer version', async () => {
    const ctx = await rigTestApp()
    try {
      const fixture = await seedRigFixture(ctx, ctx.services.live2dRigPreview as PreviewController)
      const runId = insertCompletedRun({ fixture, proposal: proposal(fixture) })
      const docs = ctx.services.live2dDocuments
      const changed = docs.applyEdit(
        fixture.documentId,
        { state: { ...fixture.state, needsRebind: true }, source: 'manual', editRunId: null },
        fixture.rowVersion,
        IDS
      )
      const restored = docs.undo(fixture.documentId, changed.rowVersion, IDS)
      expect(restored.contentHash).toBe(fixture.stateHash)
      await ctx.services.live2dRigAgent.reconcile()
      expect(ctx.services.live2dEditRuns.findByAgentRunId(runId)).toBeNull()
    } finally {
      await ctx.close()
    }
  })
})

it.skipIf(!process.env.AGENT2LIVE_RIG_SMOKE_PSD)(
  'discovers the built-in MCP and accepts a native workspace operation',
  async () => {
    const ctx = await createTestApp({ psdParse: async (input) => parsePsdBytes({ bytes: input.bytes }) })
    try {
      const { fixture, bound, id } = await bindSmokeProject(ctx)
      fixture.rowVersion = bound.rowVersion
      fixture.targetPartIds = []
      fixture.operations = [{ type: 'psd2live_workspace' }]
      const scope = { documentId: id, operations: fixture.operations }
      const names = new Set<string>()
      const results: string[] = []
      installProvider(ctx, (request) => {
        const messages = toolMessages(request)
        const seq = messages.length
        for (const tool of request.tools ?? []) names.add(tool.function.name)
        const last = messages.at(-1)
        if (last) results.push(last.text.slice(0, 1200))
        const send = (name: string, args: unknown) => chatResult('', [toolCall('native-' + seq, name, args)])
        if (seq === 0) return send('mcp.psd2live.workspace_list_operations@1', { request: { limit: 2 } })
        if (seq === 1) return send('mcp.psd2live.workspace_inspect@1', { request: { scope: 'project' } })
        if (seq === 2) {
          const payload = last?.value?.output as { data?: { data?: { state?: string } } }
          return send('mcp.psd2live.workspace_call@1', {
            operation: 'parameter_create',
            request: {
              state: payload?.data?.data?.state,
              parameter_id: 'ParamNative',
              name: 'Native',
              min: -1,
              max: 1,
              default: 0
            }
          })
        }
        if (seq === 3) return send(RIG_VALIDATE_TOOL_ID, scope)
        if (seq === 4) return send(RIG_PREVIEW_PROPOSALS_TOOL_ID, scope)
        return chatResult(rigProposalText(fixture, fixture.operations, previewAssetIdsFrom(messages, 4)))
      })
      const started = await startViaRoute(fixture, 'native-workspace')
      expect(started.statusCode).toBe(202)
      const { live2dEditRuns: edits, live2dDocuments: docs } = ctx.services
      const candidate = await waitFor(() => edits.findByAgentRunId(started.agentRunId), 45000).catch(
        (error) => {
          throw new Error(JSON.stringify({ names: [...names], results, error }))
        }
      )
      const listed = ctx.db
        .prepare("select id from mcp_tools where server_id='psd2live' and status='approved'")
        .all() as { id: string }[]
      expect(listed.length).toBeGreaterThan(5)
      expect(await ctx.services.extensions.list()).toContainEqual(
        expect.objectContaining({
          id: 'psd2live',
          source: 'builtin',
          enabled: true,
          readOnly: true,
          toolCount: listed.length
        })
      )
      const debug = ctx.services.agent
        .listAgentDefinitions()
        .find((definition) => definition.id === 'live2d.rig.optimize')
      expect(debug?.allowedTools).toContain('mcp.psd2live.workspace_call@1')
      expect(
        listed.every((tool) => names.has(tool.id)),
        JSON.stringify([...names])
      ).toBe(true)
      expect(results[0]).toContain('total')
      expect(docs.get(id).contentHash).toBe(bound.contentHash)
      const accepted = edits.accept(id, candidate.id, bound.rowVersion, IDS)
      expect(
        live2dRigDocumentStateSchema.parse(accepted.state).parameters.map((p) => p.id),
        JSON.stringify(results)
      ).toContain('ParamNative')
      expect(docs.undo(id, accepted.rowVersion, IDS).contentHash).toBe(bound.contentHash)
    } finally {
      await ctx.close()
    }
  },
  120000
)
