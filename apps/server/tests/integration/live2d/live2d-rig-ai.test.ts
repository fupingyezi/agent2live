import { describe, expect, it, vi } from 'vitest'
import {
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
import {
  LIVE2D_RIG_AGENT_DEFINITION_VERSION,
  LIVE2D_RIG_ANALYZE_ID,
  LIVE2D_RIG_EDIT_ID,
  LIVE2D_RIG_VERIFY_ID
} from '../../../src/domains/live2d/rig/agent-definitions'
import type { RigPreviewAdapter } from '../../../src/domains/live2d/rig/preview-adapter'
import type { RequestIds } from '../../../src/platform/services/request-ids'
import { createTestApp, type TestApp } from '../../helpers/app'
import { png } from '../../helpers/files'
import { seedLive2DM0, type Live2DM0Seed } from '../../helpers/seed-live2d-m0'

const IDS: RequestIds = { requestId: 'rig-agent-ai', traceId: 'rig-agent-ai' }

const INTENT = '让左眼闭眼幅度更自然，并收紧头部摆动'

const COORDINATOR_PREFIX = 'You are the Live2D rig optimization coordinator'

const ANALYZE_PREFIX = 'You are a read-only Live2D rig analyst'

const EDIT_PREFIX = 'You are the Live2D rig editor'

const VERIFY_PREFIX = 'You are a read-only Live2D rig verifier'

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

function systemOf(request: ChatRequest): string {
  const first = request.messages[0]
  return first !== undefined && typeof first.content === 'string' ? first.content : ''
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

function childOutputs(request: ChatRequest, definitionId: string): Record<string, unknown>[] {
  const outputs: Record<string, unknown>[] = []
  for (const message of toolMessages(request)) {
    const output = message.value?.output
    if (message.value?.ok !== true || output === null || typeof output !== 'object') continue
    const result = output as Record<string, unknown>
    if (result.definitionId !== definitionId) continue
    const payload = result.output
    if (payload !== null && typeof payload === 'object' && !Array.isArray(payload)) {
      outputs.push(payload as Record<string, unknown>)
    }
  }
  return outputs
}

function settledChildNotices(
  request: ChatRequest
): Array<{ status: string; schema: string; result: Record<string, unknown> | null }> {
  const notices: Array<{ status: string; schema: string; result: Record<string, unknown> | null }> = []
  for (const message of request.messages) {
    if (message.role !== 'user' || typeof message.content !== 'string') continue
    for (const line of message.content.split('\n')) {
      if (!line.startsWith('[child settled]')) continue
      const status = /status=(\S+)/.exec(line)?.[1] ?? 'unknown'
      const schema = /schema=(\S+)/.exec(line)?.[1] ?? 'unknown'
      let result: Record<string, unknown> | null = null
      const marker = line.indexOf('result=')
      if (marker >= 0) {
        try {
          const parsed = JSON.parse(line.slice(marker + 'result='.length)) as unknown
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            result = parsed as Record<string, unknown>
          }
        } catch {
          result = null
        }
      }
      notices.push({ status, schema, result })
    }
  }
  return notices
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

interface DispatchTarget {
  definitionId: string
  nodeType: 'agent' | 'tool' | 'validator'
  writesCandidate: boolean
  label: string
}

function dispatchArguments(
  fixture: Fixture,
  target: DispatchTarget,
  operations?: RigOperation[]
): Record<string, unknown> {
  return {
    nodeType: target.nodeType,
    definitionId: target.definitionId,
    definitionVersion: LIVE2D_RIG_AGENT_DEFINITION_VERSION,
    label: target.label,
    task: `${target.label} task`,
    writesCandidate: target.writesCandidate,
    context: {
      projectVersionId: fixture.projectVersionId,
      documentId: fixture.documentId,
      documentKind: 'rig',
      intent: fixture.intent,
      targetPartIds: fixture.targetPartIds,
      baseRowVersion: fixture.rowVersion,
      baseContentHash: fixture.stateHash,
      ...(operations === undefined ? {} : { operations })
    }
  }
}

function previewAssetIdsOf(output: Record<string, unknown> | undefined): string[] {
  const value = output?.previewAssetIds
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function operationsFromPreviewTool(message: { value: Record<string, unknown> | null } | undefined): string[] {
  const output = message?.value?.output
  if (message?.value?.ok !== true || output === null || typeof output !== 'object') return []
  const record = output as Record<string, unknown>
  const before = Array.isArray(record.beforeAssetIds) ? record.beforeAssetIds : []
  const after = Array.isArray(record.afterAssetIds) ? record.afterAssetIds : []
  return [...before, ...after].filter((item): item is string => typeof item === 'string')
}

function coordinatorGenerate(fixture: Fixture): ChatGenerate {
  let seq = 0
  return (request) => {
    const notices = settledChildNotices(request)
    const analyses = notices.filter(
      (notice) => notice.schema === 'live2d-rig-analysis/1' && notice.status === 'completed'
    ).length
    const edits = notices.filter((notice) => notice.schema === 'live2d-rig-edit/1')
    const editCompleted = edits.some((notice) => notice.status === 'completed')
    const editFailed = edits.some((notice) => notice.status !== 'completed')
    const verifies = notices.filter(
      (notice) => notice.schema === 'live2d-rig-verification/1' && notice.status === 'completed'
    ).length
    const results = toolMessages(request)
    const dispatched = (definitionId: string): boolean =>
      results.some((message) => {
        const output = message.value?.output
        if (output === null || typeof output !== 'object') return false
        return (output as Record<string, unknown>)['definitionId'] === definitionId
      })
    const dispatch = (target: DispatchTarget, operations?: RigOperation[]) => {
      seq += 1
      return toolCall(
        `coordinator-${seq}`,
        'orchestration.dispatch',
        dispatchArguments(fixture, target, operations)
      )
    }
    if (analyses < 2) {
      if (!dispatched(LIVE2D_RIG_ANALYZE_ID) && results.length === 0) {
        return chatResult('', [
          dispatch({
            definitionId: LIVE2D_RIG_ANALYZE_ID,
            nodeType: 'agent',
            writesCandidate: false,
            label: 'rig analyst'
          }),
          dispatch({
            definitionId: LIVE2D_RIG_ANALYZE_ID,
            nodeType: 'agent',
            writesCandidate: false,
            label: 'visual analyst'
          })
        ])
      }
      return chatResult('')
    }
    if (!dispatched(LIVE2D_RIG_EDIT_ID)) {
      return chatResult('', [
        dispatch({
          definitionId: LIVE2D_RIG_EDIT_ID,
          nodeType: 'agent',
          writesCandidate: true,
          label: 'rig editor'
        })
      ])
    }
    if (!editCompleted && !editFailed) return chatResult('')
    const editor = edits.find((notice) => notice.status === 'completed')?.result ?? null
    const operations = Array.isArray(editor?.['operations'])
      ? (editor['operations'] as RigOperation[])
      : fixture.operations
    if (!editFailed && verifies < 2) {
      if (!dispatched(LIVE2D_RIG_VERIFY_ID)) {
        return chatResult('', [
          dispatch(
            {
              definitionId: LIVE2D_RIG_VERIFY_ID,
              nodeType: 'validator',
              writesCandidate: false,
              label: 'probe validator'
            },
            operations
          ),
          dispatch(
            {
              definitionId: LIVE2D_RIG_VERIFY_ID,
              nodeType: 'validator',
              writesCandidate: false,
              label: 'visual verifier'
            },
            operations
          )
        ])
      }
      return chatResult('')
    }
    const previewIds = notices
      .filter((notice) => notice.schema === 'live2d-rig-verification/1')
      .flatMap((notice) => previewAssetIdsOf(notice.result ?? undefined))
    return chatResult(
      JSON.stringify({
        intent: fixture.intent,
        operations,
        evidence: {
          summary: '参数范围与部件层级已通过绑定预览验证',
          previewAssetIds: [...new Set(previewIds)],
          binderEvidence: { needsRebind: false, sourceLayerContentHash: fixture.layerContentHash }
        }
      })
    )
  }
}

let analyzeSeq = 0

function analyzeGenerate(): ChatGenerate {
  return () => {
    analyzeSeq += 1
    return chatResult(
      JSON.stringify({
        schemaVersion: 'live2d-rig-analysis/1',
        findings: [
          {
            partId: 'part_eyes',
            category: 'rig',
            detail: `眼睛部件参数范围检查 ${analyzeSeq}`,
            confidence: 0.8
          }
        ],
        summary: `分析完成 ${analyzeSeq}`
      })
    )
  }
}

function editGenerate(fixture: Fixture): ChatGenerate {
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
        toolCall(`edit-${seq}`, RIG_PREVIEW_PROPOSALS_TOOL_ID, {
          documentId: fixture.documentId,
          operations: fixture.operations
        })
      ])
    }
    return chatResult(
      JSON.stringify({
        schemaVersion: 'live2d-rig-edit/1',
        operations: fixture.operations,
        previewAssetIds: operationsFromPreviewTool(messages[1]),
        summary: '已生成类型化绑定操作'
      })
    )
  }
}

function verifyGenerate(fixture: Fixture): ChatGenerate {
  let seq = 0
  return (request) => {
    const messages = toolMessages(request)
    if (messages.length === 0) {
      seq += 1
      return chatResult('', [
        toolCall(`verify-${seq}`, RIG_READ_STATE_TOOL_ID, { documentId: fixture.documentId })
      ])
    }
    if (messages.length === 1) {
      seq += 1
      return chatResult('', [
        toolCall(`verify-${seq}`, RIG_PREVIEW_PROPOSALS_TOOL_ID, {
          documentId: fixture.documentId,
          operations: fixture.operations
        })
      ])
    }
    return chatResult(
      JSON.stringify({
        schemaVersion: 'live2d-rig-verification/1',
        passed: true,
        checks: [{ id: 'preview.rendered', status: 'pass', message: '前后预览可用' }],
        previewAssetIds: operationsFromPreviewTool(messages[1]),
        summary: '绑定探针通过'
      })
    )
  }
}

function routedGenerate(routes: {
  coordinator: ChatGenerate
  analyze?: ChatGenerate
  edit?: ChatGenerate
  verify?: ChatGenerate
}): ChatGenerate {
  return (request, context) => {
    const system = systemOf(request)
    if (system.startsWith(COORDINATOR_PREFIX)) return routes.coordinator(request, context)
    if (system.startsWith(ANALYZE_PREFIX)) {
      return routes.analyze?.(request, context) ?? chatResult('missing analyst')
    }
    if (system.startsWith(EDIT_PREFIX)) return routes.edit?.(request, context) ?? chatResult('missing editor')
    if (system.startsWith(VERIFY_PREFIX))
      return routes.verify?.(request, context) ?? chatResult('missing verifier')
    return chatResult('unexpected definition')
  }
}

function defaultRoutes(fixture: Fixture): Parameters<typeof routedGenerate>[0] {
  return {
    coordinator: coordinatorGenerate(fixture),
    analyze: analyzeGenerate(),
    edit: editGenerate(fixture),
    verify: verifyGenerate(fixture)
  }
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
  const verifySessionId = newId('agentSession')
  const verifyRunId = newId('agentRun')
  const verifyPayload = {
    schemaVersion: 'live2d-rig-verification/1',
    passed: true,
    checks: [{ id: 'preview.rendered', status: 'pass', message: 'fixture verify' }],
    previewAssetIds: [],
    summary: 'fixture verify passed'
  }
  fixture.ctx.db
    .prepare('insert into agent_sessions (id, created_at) values (?, ?)')
    .run(verifySessionId, now)
  fixture.ctx.db
    .prepare(
      `insert into agent_runs
       (id, session_id, parent_run_id, definition_id, definition_version, scope_kind, scope_id,
        status, input_hash, context_json, provider_connection_id, provider_model_id, idempotency_key,
        output_json, error_code, created_at, finished_at)
       values (?, ?, ?, 'live2d.rig.verify', ?, 'live2dDocument', ?, 'completed', ?, ?, null, null, ?, ?, null, ?, ?)`
    )
    .run(
      verifyRunId,
      verifySessionId,
      runId,
      LIVE2D_RIG_AGENT_DEFINITION_VERSION,
      fixture.documentId,
      hashCanonical({ verifyRunId }),
      JSON.stringify({ input: {}, baseHashes: {}, snapshotRef: null }),
      `idem-${verifyRunId}`,
      JSON.stringify({
        kind: 'child_result',
        resultSchema: 'live2d-rig-verification/1',
        resultHash: hashCanonical(verifyPayload),
        payload: verifyPayload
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

describe('live2d rig optimize runtime', () => {
  it('runs the coordinator workflow and records exactly one AI candidate', async () => {
    const app = await rigTestApp()
    const fixture = await seedRigFixture(app, app.services.live2dRigPreview as PreviewController)
    installProvider(app, routedGenerate(defaultRoutes(fixture)))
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

      const proposalEvents = (await app.services.agent.store.readEvents(started.agentRunId, 0)).filter(
        (event) => event.kind === 'proposal'
      )
      expect(proposalEvents).toHaveLength(1)
      const payload = (proposalEvents[0]?.payload as { payload?: unknown } | undefined)?.payload
      expect(live2dRigAgentProposalSchema.safeParse(payload).success).toBe(true)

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

  it('shares the coordinator cost budget across child agents', async () => {
    const ctx = await rigTestApp()
    const fixture = await seedRigFixture(ctx, ctx.services.live2dRigPreview as PreviewController)
    const routes = defaultRoutes(fixture)
    routes.analyze = (request) =>
      toolMessages(request).length === 0
        ? chatResult(
            '',
            [toolCall('budget-read', RIG_READ_STATE_TOOL_ID, { documentId: fixture.documentId })],
            usage(900_000, 0)
          )
        : chatResult(
            JSON.stringify({
              schemaVersion: 'live2d-rig-analysis/1',
              findings: [],
              summary: '高用量分析'
            })
          )
    installProvider(ctx, routedGenerate(routes))
    try {
      const started = await startViaRoute(fixture, 'rig-agent-budget')
      const settled = await terminalRun(ctx, started.agentRunId)
      expect(settled.status).toBe('failed')
      const children = await ctx.services.agent.store.listChildRuns(started.agentRunId)
      expect(children.some((child) => child.errorCode === 'AGENT_BUDGET_ROLLOUT_BUDGET')).toBe(true)
      expect(ctx.services.live2dEditRuns.findByAgentRunId(started.agentRunId)).toBeNull()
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
    installProvider(ctx, routedGenerate(defaultRoutes(wholeDocument)))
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

  it('rejects a candidate when verifier children are missing and audits the skip', async () => {
    const ctx = await rigTestApp()
    const fixture = await seedRigFixture(ctx, ctx.services.live2dRigPreview as PreviewController)
    try {
      const runId = insertCompletedRun({ fixture, proposal: proposal(fixture) })
      ctx.db
        .prepare("delete from agent_runs where parent_run_id = ? and definition_id = 'live2d.rig.verify'")
        .run(runId)
      await ctx.services.live2dRigAgent.reconcile()
      expect(ctx.services.live2dEditRuns.findByAgentRunId(runId)).toBeNull()
      const audits = ctx.db
        .prepare("select metadata_json from audit_events where action = 'live2d_rig_agent.finalize_skipped'")
        .all() as Array<{ metadata_json: string }>
      expect(audits.some((entry) => entry.metadata_json.includes('verify_not_passed'))).toBe(true)
    } finally {
      await ctx.close()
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
