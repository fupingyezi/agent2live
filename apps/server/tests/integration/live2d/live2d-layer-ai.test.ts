import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import { describe, expect, it, vi } from 'vitest'
import {
  LIVE2D_LAYER_AGENT_PROPOSAL_SCHEMA,
  hashCanonical,
  isTerminalRunStatus,
  live2dLayerAgentProposalSchema,
  live2dLayerDocumentStateSchema,
  newId,
  sha256Hex,
  type LayerOperation,
  type Live2DLayerDocumentState
} from '@agent2live/contracts'
import {
  toolSpecOfHandle,
  type SandboxBackend,
  type SandboxRunInput,
  type SandboxRunResult,
  type SkillFile,
  type SkillStore
} from '@agent2live/agent-runtime'
import type { ChatProvider, ChatRequest, ChatResult, ChatToolCall } from '@agent2live/providers'
import {
  LAYER_DOCUMENT_READ_TOOL_ID,
  LAYER_PREVIEW_TOOL_ID,
  LAYER_SELECTION_INSPECT_TOOL_ID,
  createLayerAgentToolHandles,
  inspectSelectionMask,
  readLayerDocumentSummary
} from '../../../src/domains/live2d/layers/agent-tools'
import {
  LAYER_SCRIPT_TOOL_IDS,
  LIVE2D_LAYER_AGENT_SKILL_ID,
  LIVE2D_LAYER_AGENT_SKILL_VERSION,
  LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
  LIVE2D_LAYERS_ANALYZE_ID,
  LIVE2D_LAYERS_SCRIPT_ID,
  LIVE2D_LAYERS_VERIFY_ID
} from '../../../src/domains/live2d/layers/agent-definitions'
import type { RequestIds } from '../../../src/platform/services/request-ids'
import { createTestApp, type TestApp } from '../../helpers/app'
import { jpeg, png } from '../../helpers/files'
import { seedLive2DM0, type Live2DM0Seed } from '../../helpers/seed-live2d-m0'

const IDS: RequestIds = { requestId: 'layer-agent-ai', traceId: 'layer-agent-ai' }

const INTENT = '把闭着的眼睛改回睁开，并让脸层可见'

const COORDINATOR_PREFIX = 'You are the Live2D layer optimization coordinator'

const ANALYZE_PREFIX = 'You are a read-only Live2D layer analyst'

const SCRIPT_PREFIX = 'You are the Live2D layer script author'

const VERIFY_PREFIX = 'You are a read-only Live2D layer verifier'

const SKILL_DIR = fileURLToPath(new URL('../../../../../skills/psd-layer-canvas-assistant', import.meta.url))

/** 打包安装器在后续任务落地；运行测试用同一份磁盘内容构造已加载的 Skill 清单。 */
function layerSkillStore(): SkillStore {
  const file = (path: string): SkillFile => ({
    path,
    text: readFileSync(`${SKILL_DIR}/${path}`, 'utf8'),
    bytes: null
  })
  return {
    async readManifest(ref) {
      if (ref.id !== LIVE2D_LAYER_AGENT_SKILL_ID || ref.version !== LIVE2D_LAYER_AGENT_SKILL_VERSION) {
        return null
      }
      return {
        manifest: {
          schemaVersion: 'skill-manifest/1',
          id: LIVE2D_LAYER_AGENT_SKILL_ID,
          version: LIVE2D_LAYER_AGENT_SKILL_VERSION,
          title: 'PSD 图层画布助手',
          instructions: 'instructions.md',
          references: ['references/workflow-contract.md', 'references/patch-schema.md'],
          resources: [],
          allowedTools: [...LAYER_SCRIPT_TOOL_IDS],
          limits: { maxReferenceBytes: 262_144, maxTotalBytes: 1_048_576 }
        },
        files: [
          {
            path: 'instructions.md',
            text: readFileSync(`${SKILL_DIR}/SKILL.md`, 'utf8'),
            bytes: null
          },
          file('references/workflow-contract.md'),
          file('references/patch-schema.md')
        ]
      }
    },
    async listVersions() {
      return [LIVE2D_LAYER_AGENT_SKILL_VERSION]
    }
  }
}

function layerTestApp(options: { sandbox?: SandboxBackend } = {}): Promise<TestApp> {
  return createTestApp({ ...options, skillStore: layerSkillStore() })
}

interface Fixture {
  ctx: TestApp
  seed: Live2DM0Seed
  documentId: string
  projectVersionId: string
  rowVersion: number
  state: Live2DLayerDocumentState
  maskAssetId: string
  maskBytes: Buffer
  selectionLayerId: string
  targetLayerIds: string[]
  lockedLayerId: string
  previewBytes: Map<string, Buffer>
  bindingReadyPsdAssetId: string
  bindingReadyHash: string
  intent: string
  stateHash: string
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
    headers: { ...ctx.auth, 'idempotency-key': `layer-agent-provider-${providerSeq}` },
    payload: {
      label: 'Layer agent chat',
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

async function seedLayerDocument(ctx: TestApp, seed: Live2DM0Seed): Promise<Fixture> {
  const upload = async (bytes: Buffer, name: string) => {
    const result = await ctx.services.assets.ingestUpload({
      bytes,
      declaredMime: 'image/png',
      originalName: name,
      requestId: IDS.requestId,
      traceId: IDS.traceId
    })
    return result.asset
  }
  const layers = [
    { id: 'l_body', role: 'body' as const, color: { r: 12, g: 24, b: 36 }, locked: false },
    { id: 'l_face', role: 'face' as const, color: { r: 220, g: 190, b: 170 }, locked: false },
    { id: 'l_eyes', role: 'eyes' as const, color: { r: 80, g: 120, b: 200 }, locked: false },
    { id: 'l_mouth', role: 'mouth' as const, color: { r: 200, g: 80, b: 90 }, locked: false },
    { id: 'l_pin', role: 'other' as const, color: { r: 50, g: 50, b: 50 }, locked: true }
  ]
  const previewBytes = new Map<string, Buffer>()
  const assets = new Map<string, string>()
  for (const layer of layers) {
    const bytes = await png(64, 96, layer.color)
    const asset = await upload(bytes, `${layer.id}.png`)
    previewBytes.set(asset.id, bytes)
    assets.set(layer.id, asset.id)
  }
  const bindingBytes = await png(320, 480, { r: 250, g: 10, b: 10 })
  const binding = await upload(bindingBytes, 'binding-ready.psd.png')
  const maskBytes = await sharp({
    create: { width: 320, height: 480, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } }
  })
    .composite([{ input: await png(40, 60, { r: 255, g: 255, b: 255 }), left: 20, top: 30 }])
    .png()
    .toBuffer()
  const mask = await upload(maskBytes, 'selection-mask.png')
  const state = live2dLayerDocumentStateSchema.parse({
    schema: 'live2d-layer-document/1',
    sourceKind: 'psd_import',
    width: 320,
    height: 480,
    bindingReadyPsdAssetId: binding.id,
    items: layers.map((layer) => ({
      id: layer.id,
      name: layer.id,
      role: layer.role,
      bbox: [0, 0, 320, 480],
      visible: true,
      opacity: 1,
      blendMode: 'normal',
      previewAssetId: assets.get(layer.id),
      locked: layer.locked
    })),
    validation: { passed: true, blockers: [], warnings: ['layer has no semantic role: l_pin'] }
  })
  const document = ctx.services.live2dDocuments.get(seed.documentIds.layers)
  const updated = ctx.services.live2dDocuments.applyEdit(
    document.id,
    { state, source: 'manual', editRunId: null },
    document.rowVersion,
    IDS
  )
  await createChatConnection(ctx)
  return {
    ctx,
    seed,
    documentId: updated.id,
    projectVersionId: seed.live2dProjectVersionId,
    rowVersion: updated.rowVersion,
    state,
    maskAssetId: mask.id,
    maskBytes,
    targetLayerIds: ['l_face', 'l_eyes'],
    lockedLayerId: 'l_pin',
    previewBytes,
    bindingReadyPsdAssetId: binding.id,
    bindingReadyHash: sha256Hex(bindingBytes),
    // mask 是选区图层的本地像素；夹具里所有图层同尺寸，任选 l_face 作为选区图层。
    selectionLayerId: 'l_face',
    intent: INTENT,
    stateHash: updated.contentHash
  }
}

function scriptedSandbox(
  ctx: TestApp,
  handler?: (input: SandboxRunInput) => Promise<SandboxRunResult>
): SandboxBackend {
  return {
    async availability() {
      return { available: true, backend: 'test-sandbox', profileVersion: 'test/1' }
    },
    async run(input) {
      if (handler !== undefined) return handler(input)
      const bytes = await png(64, 96, { r: 30, g: 160, b: 90 })
      const ingested = await ctx.services.assets.ingestGenerated({
        bytes,
        mimeType: 'image/png',
        sourceRef: `sandbox:${input.runId}`,
        modelRef: 'test-sandbox'
      })
      return {
        ok: true,
        manifest: {
          schemaVersion: 'sandbox-manifest/1',
          outputs: [
            {
              name: 'pixels.png',
              mediaType: 'image/png',
              sha256: sha256Hex(bytes),
              bytes: bytes.length,
              assetId: ingested.asset.id
            }
          ],
          notes: []
        },
        durationMs: 1,
        exitCode: 0
      }
    }
  }
}

/** 成功脚本需要把产物登记为资产，而应用构造时才能拿到资产服务，因此用 holder 延迟解析。 */
function lazyScriptedSandbox(holder: { ctx: TestApp | null }): SandboxBackend {
  return {
    async availability() {
      return { available: true, backend: 'test-sandbox', profileVersion: 'test/1' }
    },
    async run(input) {
      const ctx = holder.ctx
      if (ctx === null) throw new Error('test sandbox is not bound to an app')
      return scriptedSandbox(ctx).run(input)
    }
  }
}

function failureSandbox(code: string): SandboxBackend {
  return {
    async availability() {
      return { available: true, backend: 'test-sandbox', profileVersion: 'test/1' }
    },
    async run() {
      return {
        ok: false,
        code,
        durationMs: 1,
        exitCode: 1,
        signal: null
      }
    }
  }
}

type ChatGenerate = (
  request: ChatRequest,
  context: { requestId: string; signal?: AbortSignal }
) => Promise<ChatResult> | ChatResult

function usage(inputTokens = 10, outputTokens = 10) {
  return { inputTokens, outputTokens }
}

function chatResult(text: string, toolCalls: ChatToolCall[] = [], tokens = usage()): ChatResult {
  return {
    text,
    model: 'fake-layer-chat',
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

function childOutput(request: ChatRequest, definitionId: string): Record<string, unknown> | null {
  for (const message of toolMessages(request)) {
    const output = message.value?.output
    if (message.value?.ok !== true || output === null || typeof output !== 'object') continue
    const result = output as Record<string, unknown>
    if (result.definitionId !== definitionId) continue
    const payload = result.output
    return payload !== null && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : null
  }
  return null
}

/** 结算通知里的 result=<json> 预览；非 JSON 或非对象都不是子结果。 */
function noticeResultOf(line: string): Record<string, unknown> | null {
  const marker = line.indexOf('result=')
  if (marker < 0) return null
  try {
    const parsed = JSON.parse(line.slice(marker + 'result='.length)) as unknown
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

/** 异步派发把子结果作为 `[child settled] ... result=<json>` 注入用户消息。 */
function settledChildOutputs(request: ChatRequest): Array<Record<string, unknown>> {
  const outputs: Array<Record<string, unknown>> = []
  for (const message of request.messages) {
    if (message.role !== 'user' || typeof message.content !== 'string') continue
    for (const line of message.content.split('\n')) {
      const value = noticeResultOf(line)
      if (value !== null) outputs.push(value)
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
      notices.push({ status, schema, result: noticeResultOf(line) })
    }
  }
  return notices
}

function settledScriptOutput(request: ChatRequest): Record<string, unknown> | null {
  return (
    settledChildOutputs(request).find((output) => output['schemaVersion'] === 'live2d-layer-script/1') ?? null
  )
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

interface DispatchTarget {
  definitionId: string
  nodeType: 'agent' | 'validator'
  writesCandidate: boolean
  label: string
}

function dispatchArguments(
  fixture: Fixture,
  target: DispatchTarget,
  operations?: LayerOperation[]
): Record<string, unknown> {
  return {
    nodeType: target.nodeType,
    definitionId: target.definitionId,
    definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
    label: target.label,
    task: `${target.label} task`,
    writesCandidate: target.writesCandidate,
    context: {
      projectVersionId: fixture.projectVersionId,
      documentId: fixture.documentId,
      documentKind: 'layers',
      intent: fixture.intent,
      selectionMaskAssetId: fixture.maskAssetId,
      selectionLayerId: fixture.selectionLayerId,
      targetLayerIds: fixture.targetLayerIds,
      baseRowVersion: fixture.rowVersion,
      baseContentHash: fixture.stateHash,
      ...(operations === undefined ? {} : { operations })
    }
  }
}

function coordinatorGenerate(fixture: Fixture, operations: LayerOperation[]): ChatGenerate {
  let seq = 0
  return (request) => {
    const notices = settledChildNotices(request)
    const analyses = notices.filter(
      (notice) => notice.schema === 'live2d-layer-analysis/1' && notice.status === 'completed'
    ).length
    const scriptNotices = notices.filter((notice) => notice.schema === 'live2d-layer-script/1')
    const scriptCompleted = scriptNotices.some((notice) => notice.status === 'completed')
    const scriptFailed = scriptNotices.some((notice) => notice.status !== 'completed')
    const verifies = notices.filter(
      (notice) => notice.schema === 'live2d-layer-verification/1' && notice.status === 'completed'
    ).length
    const results = toolMessages(request)
    const dispatched = (definitionId: string): boolean =>
      results.some((message) => {
        const output = message.value?.output
        if (output === null || typeof output !== 'object') return false
        return (output as Record<string, unknown>)['definitionId'] === definitionId
      })
    const dispatch = (target: DispatchTarget, extra?: LayerOperation[]) => {
      seq += 1
      return toolCall(
        `coordinator-${seq}`,
        'orchestration.dispatch',
        dispatchArguments(fixture, target, extra)
      )
    }
    if (analyses < 3) {
      if (!dispatched(LIVE2D_LAYERS_ANALYZE_ID) && results.length === 0) {
        return chatResult('', [
          dispatch({
            definitionId: LIVE2D_LAYERS_ANALYZE_ID,
            nodeType: 'agent',
            writesCandidate: false,
            label: 'layer analyst'
          }),
          dispatch({
            definitionId: LIVE2D_LAYERS_ANALYZE_ID,
            nodeType: 'agent',
            writesCandidate: false,
            label: 'visual analyst'
          }),
          dispatch({
            definitionId: LIVE2D_LAYERS_ANALYZE_ID,
            nodeType: 'agent',
            writesCandidate: false,
            label: 'selection analyst'
          })
        ])
      }
      return chatResult('')
    }
    if (!dispatched(LIVE2D_LAYERS_SCRIPT_ID)) {
      return chatResult('', [
        dispatch({
          definitionId: LIVE2D_LAYERS_SCRIPT_ID,
          nodeType: 'agent',
          writesCandidate: true,
          label: 'script author'
        })
      ])
    }
    if (!scriptCompleted && !scriptFailed) return chatResult('')
    if (!scriptFailed && verifies < 2) {
      if (!dispatched(LIVE2D_LAYERS_VERIFY_ID)) {
        return chatResult('', [
          dispatch(
            {
              definitionId: LIVE2D_LAYERS_VERIFY_ID,
              nodeType: 'validator',
              writesCandidate: false,
              label: 'deterministic verifier'
            },
            operations
          ),
          dispatch(
            {
              definitionId: LIVE2D_LAYERS_VERIFY_ID,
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
    const script = settledScriptOutput(request)
    const previewAssetIds = Array.isArray(script?.previewAssetIds)
      ? (script?.previewAssetIds as string[])
      : []
    const sandboxRunId = typeof script?.sandboxRunId === 'string' ? script.sandboxRunId : undefined
    return chatResult(
      JSON.stringify({
        intent: fixture.intent,
        operations,
        evidence: {
          summary: '图层操作已通过确定性检查',
          previewAssetIds,
          ...(sandboxRunId === undefined ? {} : { sandboxRunId })
        }
      })
    )
  }
}

function analyzeGenerate(): ChatGenerate {
  return () =>
    chatResult(
      JSON.stringify({
        schemaVersion: 'live2d-layer-analysis/1',
        findings: [{ category: 'selection', detail: '选区覆盖眼睛与脸层', confidence: 0.9 }],
        summary: '分析完成'
      })
    )
}

function scriptGenerate(fixture: Fixture, operations: LayerOperation[]): ChatGenerate {
  let seq = 0
  return (request) => {
    const messages = toolMessages(request)
    if (messages.length === 0) {
      seq += 1
      return chatResult('', [
        toolCall(`script-${seq}`, 'sandbox.execute_script', {
          script: { language: 'typescript', source: 'export const ok = true' },
          inputs: []
        })
      ])
    }
    const sandbox = messages[0]?.value
    if (sandbox?.ok !== true) {
      return chatResult('沙箱运行失败，无法生成可用补丁')
    }
    if (messages.length === 1) {
      seq += 1
      return chatResult('', [
        toolCall(`script-${seq}`, 'layer.preview', {
          documentId: fixture.documentId,
          operations
        })
      ])
    }
    const preview = messages[1]?.value
    const output = preview?.output
    const previewAssetIds =
      preview?.ok === true && output !== null && typeof output === 'object'
        ? [
            String((output as Record<string, unknown>).beforeAssetId),
            String((output as Record<string, unknown>).afterAssetId)
          ]
        : []
    return chatResult(
      JSON.stringify({
        schemaVersion: 'live2d-layer-script/1',
        operations,
        previewAssetIds,
        sandboxRunId: 'sbx_layer_1',
        summary: '沙箱脚本与预览完成'
      })
    )
  }
}

function verifyGenerate(): ChatGenerate {
  return () =>
    chatResult(
      JSON.stringify({
        schemaVersion: 'live2d-layer-verification/1',
        passed: true,
        checks: [{ id: 'operations.valid', status: 'pass', message: '操作未触碰锁定图层' }],
        visualDelta: { changedAreaRatio: 0.02, edgesContinuous: true, observed: '眼部区域边界连续' },
        summary: '验证通过'
      })
    )
}

function routedGenerate(routes: {
  coordinator: ChatGenerate
  analyze?: ChatGenerate
  script?: ChatGenerate
  verify?: ChatGenerate
  onRequest?: (kind: 'coordinator' | 'analyze' | 'script' | 'verify' | 'other', request: ChatRequest) => void
}): ChatGenerate {
  return (request, context) => {
    const system = systemOf(request)
    if (system.startsWith(COORDINATOR_PREFIX)) {
      routes.onRequest?.('coordinator', request)
      return routes.coordinator(request, context)
    }
    if (system.startsWith(ANALYZE_PREFIX)) {
      routes.onRequest?.('analyze', request)
      return routes.analyze?.(request, context) ?? chatResult('missing analyzer')
    }
    if (system.startsWith(SCRIPT_PREFIX)) {
      routes.onRequest?.('script', request)
      return routes.script?.(request, context) ?? chatResult('missing script author')
    }
    if (system.startsWith(VERIFY_PREFIX)) {
      routes.onRequest?.('verify', request)
      return routes.verify?.(request, context) ?? chatResult('missing verifier')
    }
    routes.onRequest?.('other', request)
    return chatResult('unexpected definition')
  }
}

function defaultOperations(): LayerOperation[] {
  return [
    { type: 'set_visibility', layerId: 'l_face', visible: true },
    { type: 'set_opacity', layerId: 'l_eyes', opacity: 0.5 }
  ]
}

async function startViaRoute(
  fixture: Fixture,
  key: string,
  expectedDocumentRowVersion = fixture.rowVersion,
  intent = fixture.intent
): Promise<{ statusCode: number; agentRunId: string }> {
  const response = await fixture.ctx.app.inject({
    method: 'POST',
    url: `/api/v1/live2d-documents/${fixture.documentId}/layer-agent-runs`,
    headers: { ...fixture.ctx.auth, 'idempotency-key': key },
    payload: {
      intent,
      selectionMaskAssetId: fixture.maskAssetId,
      selectionLayerId: fixture.selectionLayerId,
      targetLayerIds: fixture.targetLayerIds,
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

function eventKinds(ctx: TestApp, runId: string): Promise<string[]> {
  return ctx.services.agent.store.readEvents(runId, 0).then((events) => events.map((event) => event.kind))
}

interface InsertRunInput {
  fixture: Fixture
  proposal: Record<string, unknown>
  baseContentHash?: string
  status?: 'completed' | 'unknown_outcome'
  runId?: string
}

function insertCompletedRun(input: InsertRunInput): string {
  const { fixture } = input
  const runId = input.runId ?? newId('agentRun')
  const sessionId = newId('agentSession')
  const now = fixture.ctx.clock.now()
  const context = {
    projectVersionId: fixture.projectVersionId,
    documentId: fixture.documentId,
    documentKind: 'layers',
    intent: fixture.intent,
    selectionMaskAssetId: fixture.maskAssetId,
    selectionLayerId: fixture.selectionLayerId,
    targetLayerIds: fixture.targetLayerIds,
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
       values (?, ?, null, 'live2d.layers.optimize', ?, 'live2dDocument', ?, ?, ?, ?, null, null, ?, ?, null, ?, ?)`
    )
    .run(
      runId,
      sessionId,
      LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
      fixture.documentId,
      input.status ?? 'completed',
      hashCanonical({ run: runId }),
      JSON.stringify({
        input: context,
        baseHashes: { live2dDocument: input.baseContentHash ?? fixture.stateHash },
        snapshotRef: null
      }),
      `idem-${runId}`,
      JSON.stringify({
        kind: 'proposal',
        proposalSchema: LIVE2D_LAYER_AGENT_PROPOSAL_SCHEMA,
        proposalHash: hashCanonical(input.proposal),
        payload: input.proposal
      }),
      now,
      now
    )
  const verifySessionId = newId('agentSession')
  const verifyRunId = newId('agentRun')
  const verifyPayload = {
    schemaVersion: 'live2d-layer-verification/1',
    passed: true,
    checks: [{ id: 'operations.valid', status: 'pass', message: 'fixture verify' }],
    visualDelta: { changedAreaRatio: 0, edgesContinuous: true, observed: 'fixture' },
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
       values (?, ?, ?, 'live2d.layers.verify', ?, 'live2dDocument', ?, 'completed', ?, ?, null, null, ?, ?, null, ?, ?)`
    )
    .run(
      verifyRunId,
      verifySessionId,
      runId,
      LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
      fixture.documentId,
      hashCanonical({ verifyRunId }),
      JSON.stringify({ input: {}, baseHashes: {}, snapshotRef: null }),
      `idem-${verifyRunId}`,
      JSON.stringify({
        kind: 'child_result',
        resultSchema: 'live2d-layer-verification/1',
        resultHash: hashCanonical(verifyPayload),
        payload: verifyPayload
      }),
      now,
      now
    )
  return runId
}

function proposal(
  fixture: Fixture,
  operations: LayerOperation[],
  evidence: Record<string, unknown> = { summary: '插入的候选', previewAssetIds: [] }
): Record<string, unknown> {
  return { intent: fixture.intent, operations, evidence }
}

async function generatedAsset(
  fixture: Fixture,
  runId: string,
  width: number,
  height: number
): Promise<string> {
  const result = await fixture.ctx.services.assets.ingestGenerated({
    bytes: await png(width, height, { r: 10, g: 200, b: 120 }),
    mimeType: 'image/png',
    sourceRef: `live2d-layer-asset:${runId}`,
    modelRef: 'test-layer-asset'
  })
  return result.asset.id
}

async function generatedJpegAsset(
  fixture: Fixture,
  runId: string,
  width: number,
  height: number
): Promise<string> {
  const result = await fixture.ctx.services.assets.ingestGenerated({
    bytes: await jpeg(width, height),
    mimeType: 'image/jpeg',
    sourceRef: `live2d-layer-asset:${runId}`,
    modelRef: 'test-layer-asset'
  })
  return result.asset.id
}

async function uploadedAsset(fixture: Fixture, width: number, height: number): Promise<string> {
  const result = await fixture.ctx.services.assets.ingestUpload({
    bytes: await png(width, height, { r: 30, g: 60, b: 90 }),
    declaredMime: 'image/png',
    originalName: 'user-pixels.png',
    requestId: IDS.requestId,
    traceId: IDS.traceId
  })
  return result.asset.id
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

describe('live2d layer optimize runtime', () => {
  it('accepts full target layers without a pixel selection mask', async () => {
    const app = await layerTestApp()
    const seed = await seedLive2DM0(app)
    const fixture = await seedLayerDocument(app, seed)

    const response = await app.app.inject({
      method: 'POST',
      url: `/api/v1/live2d-documents/${fixture.documentId}/layer-agent-runs`,
      headers: { ...app.auth, 'idempotency-key': 'layer-agent-full-layers' },
      payload: {
        intent: '调整整层明暗',
        selectionMaskAssetId: null,
        selectionLayerId: null,
        targetLayerIds: fixture.targetLayerIds,
        expectedDocumentRowVersion: fixture.rowVersion
      }
    })

    expect(response.statusCode).toBe(202)
    const started = response.json<{ agentRunId: string }>()
    const run = await app.services.agent.harness.getRun(started.agentRunId)
    expect(run?.context).toMatchObject({
      selectionMaskAssetId: null,
      selectionLayerId: null,
      targetLayerIds: fixture.targetLayerIds
    })
    await app.services.agent.harness.interrupt(started.agentRunId)
    const settled = await terminalRun(app, started.agentRunId)
    expect(settled.status).toBe('cancelled')
  })

  it('accepts a document-space selection mask without a selection layer', async () => {
    const app = await layerTestApp()
    const seed = await seedLive2DM0(app)
    const fixture = await seedLayerDocument(app, seed)

    const response = await app.app.inject({
      method: 'POST',
      url: `/api/v1/live2d-documents/${fixture.documentId}/layer-agent-runs`,
      headers: { ...app.auth, 'idempotency-key': 'layer-agent-document-mask' },
      payload: {
        intent: '调整跨图层选区',
        selectionMaskAssetId: fixture.maskAssetId,
        selectionLayerId: null,
        targetLayerIds: fixture.targetLayerIds,
        expectedDocumentRowVersion: fixture.rowVersion
      }
    })

    expect(response.statusCode).toBe(202)
    const started = response.json<{ agentRunId: string }>()
    const run = await app.services.agent.harness.getRun(started.agentRunId)
    expect(run?.context).toMatchObject({
      selectionMaskAssetId: fixture.maskAssetId,
      selectionLayerId: null,
      targetLayerIds: fixture.targetLayerIds
    })
    await app.services.agent.harness.interrupt(started.agentRunId)
    const settled = await terminalRun(app, started.agentRunId)
    expect(settled.status).toBe('cancelled')
  })

  it('runs the coordinator workflow and records exactly one AI candidate', async () => {
    const holder: { ctx: TestApp | null } = { ctx: null }
    const app = await layerTestApp({ sandbox: lazyScriptedSandbox(holder) })
    holder.ctx = app
    const seed = await seedLive2DM0(app)
    const fixture = await seedLayerDocument(app, seed)
    const operations = defaultOperations()
    const requests: ChatRequest[] = []
    installProvider(
      app,
      routedGenerate({
        coordinator: coordinatorGenerate(fixture, operations),
        analyze: analyzeGenerate(),
        script: scriptGenerate(fixture, operations),
        verify: verifyGenerate(),
        onRequest: (_kind, request) => requests.push(request)
      })
    )
    try {
      const staleRow = await app.app.inject({
        method: 'POST',
        url: `/api/v1/live2d-documents/${fixture.documentId}/layer-agent-runs`,
        headers: { ...app.auth, 'idempotency-key': 'layer-agent-stale-row' },
        payload: {
          intent: fixture.intent,
          selectionMaskAssetId: fixture.maskAssetId,
          selectionLayerId: fixture.selectionLayerId,
          targetLayerIds: fixture.targetLayerIds,
          expectedDocumentRowVersion: 99
        }
      })
      expect(staleRow.statusCode).toBe(409)
      expect(staleRow.json<{ error: { code: string } }>().error.code).toBe('ROW_VERSION_CONFLICT')

      const started = await startViaRoute(fixture, 'layer-agent-success')
      expect(started.statusCode).toBe(202)
      expect(started.agentRunId).toMatch(/^arun_/)
      const startedRun = await app.services.agent.harness.getRun(started.agentRunId)
      expect(startedRun?.context).toMatchObject({ selectionLayerId: fixture.selectionLayerId })
      const replay = await startViaRoute(fixture, 'layer-agent-success')
      expect(replay.agentRunId).toBe(started.agentRunId)

      const settled = await terminalRun(app, started.agentRunId)
      expect(settled.status).toBe('completed')
      const candidate = await waitFor(() => app.services.live2dEditRuns.findByAgentRunId(started.agentRunId))
      expect(candidate).toMatchObject({
        agentRunId: started.agentRunId,
        documentId: fixture.documentId,
        operationSource: 'ai',
        status: 'preview_ready',
        proposalSchema: LIVE2D_LAYER_AGENT_PROPOSAL_SCHEMA,
        intent: fixture.intent
      })
      expect(candidate.evidence.previewAssetIds).toHaveLength(2)
      expect(candidate.evidence.sandboxRunId).toBe('sbx_layer_1')
      expect(candidate.beforeAssetIds).toHaveLength(1)
      expect(candidate.afterAssetIds).toHaveLength(1)
      const candidateState = live2dLayerDocumentStateSchema.parse(candidate.candidateState)
      expect(candidateState.items.find((item) => item.id === 'l_face')?.visible).toBe(true)
      expect(candidateState.items.find((item) => item.id === 'l_eyes')?.opacity).toBe(0.5)

      const untouched = app.services.live2dDocuments.get(fixture.documentId)
      expect(untouched.contentHash).toBe(fixture.stateHash)
      expect(untouched.rowVersion).toBe(fixture.rowVersion)

      const kinds = await eventKinds(app, started.agentRunId)
      for (const kind of [
        'checkpoint',
        'user.message',
        'assistant.message',
        'tool.call.requested',
        'tool.call.decided',
        'tool.result',
        'proposal',
        'usage'
      ]) {
        expect(kinds).toContain(kind)
      }
      const proposalEvent = (await app.services.agent.store.readEvents(started.agentRunId, 0)).find(
        (event) => event.kind === 'proposal'
      )
      expect(proposalEvent?.payload).toMatchObject({ proposalSchema: LIVE2D_LAYER_AGENT_PROPOSAL_SCHEMA })
      const proposalPayload = proposalEvent?.payload as { payload?: unknown } | undefined
      expect(live2dLayerAgentProposalSchema.safeParse(proposalPayload?.payload).success).toBe(true)

      // 运行期回传的图片只能来自工具产出：预览的前后图、定位叠加图或沙箱产物，
      // 而不是原始 PSD 或准备阶段的整张原画。预览发生在脚本子 run 里，要顺着派发结果遍历。
      const toolImageAssetIds = new Set<string>()
      const runIds = [started.agentRunId]
      for (let index = 0; index < runIds.length; index += 1) {
        for (const event of await app.services.agent.store.readEvents(runIds[index]!, 0)) {
          if (event.kind !== 'tool.result') continue
          const payload = event.payload as { result?: { output?: unknown } } | undefined
          const output = payload?.result?.output
          if (output === null || typeof output !== 'object' || Array.isArray(output)) continue
          const record = output as Record<string, unknown>
          if (typeof record.childRunId === 'string' && record.childRunId.length > 0) {
            runIds.push(record.childRunId)
          }
          for (const key of ['beforeAssetId', 'afterAssetId', 'assetId', 'overlayAssetId']) {
            const value = record[key]
            if (typeof value === 'string' && value.length > 0) toolImageAssetIds.add(value)
          }
          const outputs = record.outputs
          if (!Array.isArray(outputs)) continue
          for (const entry of outputs) {
            if (entry === null || typeof entry !== 'object') continue
            const assetId = (entry as Record<string, unknown>).assetId
            if (typeof assetId === 'string' && assetId.length > 0) toolImageAssetIds.add(assetId)
          }
        }
      }
      const allowedImageHashes = new Set<string>([
        sha256Hex(fixture.maskBytes),
        ...fixture.targetLayerIds.map((layerId) => {
          const assetId = fixture.state.items.find((item) => item.id === layerId)!.previewAssetId
          return sha256Hex(fixture.previewBytes.get(assetId)!)
        }),
        ...[...toolImageAssetIds].map((assetId) => sha256Hex(app.services.assets.openContent(assetId).bytes))
      ])
      expect(requests.length).toBeGreaterThan(0)
      for (const request of requests) {
        const serialized = JSON.stringify(request.messages)
        expect(serialized).not.toContain(fixture.bindingReadyPsdAssetId)
        expect(serialized).not.toContain('bindingReadyPsdAssetId')
        for (const message of request.messages) {
          if (!Array.isArray(message.content)) continue
          for (const part of message.content) {
            if (part.type !== 'image') continue
            const hash = sha256Hex(part.data)
            expect(hash).not.toBe(fixture.bindingReadyHash)
            expect(allowedImageHashes.has(hash)).toBe(true)
          }
        }
      }

      const listed = await app.app.inject({
        method: 'GET',
        url: `/api/v1/live2d-documents/${fixture.documentId}/layer-agent-runs`,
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

  it('rejects the same idempotency key used for a different request', async () => {
    const ctx = await layerTestApp()
    const seed = await seedLive2DM0(ctx)
    const fixture = await seedLayerDocument(ctx, seed)
    installProvider(
      ctx,
      routedGenerate({
        coordinator: () => chatResult('{"intent":"hold","operations":[],"evidence":{}}')
      })
    )
    try {
      const first = await startViaRoute(fixture, 'layer-agent-reused-key')
      expect(first.statusCode).toBe(202)
      const reused = await startViaRoute(fixture, 'layer-agent-reused-key', fixture.rowVersion, '另一个意图')
      expect(reused.statusCode).toBe(409)
      await terminalRun(ctx, first.agentRunId)
      expect(await ctx.services.live2dEditRuns.findByAgentRunId(first.agentRunId)).toBeNull()
    } finally {
      await ctx.close()
    }
  })

  it('rejects a selection mask that does not match the selection layer size', async () => {
    const ctx = await layerTestApp()
    const seed = await seedLive2DM0(ctx)
    const fixture = await seedLayerDocument(ctx, seed)
    try {
      const mask = await uploadedAsset(fixture, 64, 64)
      const response = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/live2d-documents/${fixture.documentId}/layer-agent-runs`,
        headers: { ...ctx.auth, 'idempotency-key': 'layer-agent-mask-size' },
        payload: {
          intent: fixture.intent,
          selectionMaskAssetId: mask,
          selectionLayerId: fixture.selectionLayerId,
          targetLayerIds: fixture.targetLayerIds,
          expectedDocumentRowVersion: fixture.rowVersion
        }
      })
      expect(response.statusCode).toBe(400)
      const body = response.json<{
        error: { code: string; details: { reason?: string } }
      }>()
      expect(body.error.code).toBe('REQUEST_INVALID')
      expect(body.error.details.reason).toContain('does not match the selection layer size')
    } finally {
      await ctx.close()
    }
  })

  it('rejects a selection layer that is not in the document', async () => {
    const ctx = await layerTestApp()
    const seed = await seedLive2DM0(ctx)
    const fixture = await seedLayerDocument(ctx, seed)
    try {
      const response = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/live2d-documents/${fixture.documentId}/layer-agent-runs`,
        headers: { ...ctx.auth, 'idempotency-key': 'layer-agent-selection-layer' },
        payload: {
          intent: fixture.intent,
          selectionMaskAssetId: fixture.maskAssetId,
          selectionLayerId: 'l_missing',
          targetLayerIds: fixture.targetLayerIds,
          expectedDocumentRowVersion: fixture.rowVersion
        }
      })
      expect(response.statusCode).toBe(400)
      const body = response.json<{
        error: { code: string; details: { reason?: string } }
      }>()
      expect(body.error.code).toBe('REQUEST_INVALID')
      expect(body.error.details.reason).toContain('selection layer is not in the document')
    } finally {
      await ctx.close()
    }
  })

  it('exposes only minimized layer indexes and selection metadata to the model', async () => {
    const ctx = await layerTestApp()
    const seed = await seedLive2DM0(ctx)
    const fixture = await seedLayerDocument(ctx, seed)
    try {
      const summary = readLayerDocumentSummary(ctx.services.live2dDocuments, {
        documentId: fixture.documentId
      })
      expect(summary.layerCount).toBe(5)
      expect(summary.items.find((item) => item.id === fixture.lockedLayerId)?.locked).toBe(true)
      const faceItem = fixture.state.items.find((item) => item.id === 'l_face')
      if (faceItem?.pixelAssetId !== undefined) {
        expect(summary.items.find((item) => item.id === 'l_face')).toMatchObject({
          pixelAssetId: faceItem.pixelAssetId,
          hasPixelAsset: true
        })
      }
      expect(JSON.stringify(summary)).not.toContain('bindingReadyPsdAssetId')
      expect(JSON.stringify(summary)).not.toContain(fixture.bindingReadyPsdAssetId)

      const inspection = await inspectSelectionMask(
        { documents: ctx.services.live2dDocuments, assets: ctx.services.assets },
        {
          documentId: fixture.documentId,
          maskAssetId: fixture.maskAssetId,
          selectionLayerId: fixture.selectionLayerId
        }
      )
      expect(inspection).toMatchObject({
        assetId: fixture.maskAssetId,
        layerId: fixture.selectionLayerId,
        width: 320,
        height: 480,
        origin: [0, 0],
        bbox: [20, 30, 60, 90],
        canvasBbox: [20, 30, 60, 90],
        pixelCount: 2400
      })
      expect(inspection.coverage).toBeCloseTo(2400 / (320 * 480), 5)
      expect(JSON.stringify(inspection)).not.toContain('Uint8Array')

      const handles = createLayerAgentToolHandles({
        documents: ctx.services.live2dDocuments,
        assets: ctx.services.assets,
        previews: {
          async render() {
            return { beforeAssetId: 'ast_before', afterAssetId: 'ast_after', width: 1, height: 1 }
          }
        },
        async generateAsset() {
          throw new Error('not executed')
        }
      })
      const preview = handles.find((handle) => handle.id === LAYER_PREVIEW_TOOL_ID)!
      const spec = toolSpecOfHandle(preview)!
      const runScope = { kind: 'live2dDocument', id: fixture.documentId }
      await expect(
        spec.scope!.resolveBinding(
          {
            documentId: fixture.documentId,
            operations: [{ type: 'set_visibility', layerId: 'l_absent', visible: false }]
          },
          { run: { id: 'arun_scope', scope: runScope } }
        )
      ).rejects.toThrow(/l_absent/)
      await expect(
        spec.scope!.resolveBinding(
          { documentId: fixture.documentId, operations: defaultOperations() },
          { run: { id: 'arun_scope', scope: runScope } }
        )
      ).resolves.toMatchObject({
        rootScope: runScope,
        resource: { kind: 'live2dDocument', id: fixture.documentId }
      })
      const newLayer = fixture.state.items.find((item) => item.id === 'l_face')!
      await expect(
        spec.scope!.resolveBinding(
          {
            documentId: fixture.documentId,
            operations: [
              {
                type: 'add_layer',
                layer: {
                  ...newLayer,
                  id: 'l_added',
                  previewAssetId: newLayer.previewAssetId,
                  bbox: [0, 0, 16, 16]
                }
              }
            ]
          },
          { run: { id: 'arun_scope', scope: runScope } }
        )
      ).resolves.toMatchObject({
        rootScope: runScope,
        resource: { kind: 'live2dDocument', id: fixture.documentId }
      })
      const readTool = handles.find((handle) => handle.id === LAYER_DOCUMENT_READ_TOOL_ID)!
      const readSpec = toolSpecOfHandle(readTool)!
      await expect(
        readSpec.scope!.resolveBinding(
          { documentId: fixture.seed.documentIds.preparation },
          { run: { id: 'arun_scope', scope: runScope } }
        )
      ).rejects.toThrow(/documentId/)
      const inspectSpec = toolSpecOfHandle(
        handles.find((handle) => handle.id === LAYER_SELECTION_INSPECT_TOOL_ID)!
      )!
      expect(inspectSpec.scope?.requiresBase).toBe(true)
    } finally {
      await ctx.close()
    }
  })

  it('aborts a runaway tool loop at the token budget boundary instead of a step count', async () => {
    const app = await layerTestApp()
    const seed = await seedLive2DM0(app)
    const fixture = await seedLayerDocument(app, seed)
    let seq = 0
    installProvider(
      app,
      routedGenerate({
        // 每次响应都报大额用量：第二次响应把累计 token 推过 500k 上限，在记账边界中止。
        coordinator: () => {
          seq += 1
          return chatResult(
            '',
            [toolCall(`step-${seq}`, LAYER_DOCUMENT_READ_TOOL_ID, { documentId: fixture.documentId })],
            usage(300_000, 0)
          )
        }
      })
    )
    try {
      const started = await startViaRoute(fixture, 'layer-agent-runaway-tools')
      const settled = await terminalRun(app, started.agentRunId)
      expect(settled.status).toBe('failed')
      expect(settled.errorCode).toBe('AGENT_BUDGET_ROLLOUT_BUDGET')
      expect(app.services.live2dEditRuns.findByAgentRunId(started.agentRunId)).toBeNull()
    } finally {
      await app.close()
    }
  })

  it('cancels an interrupted run without recording a candidate', async () => {
    const ctx = await layerTestApp()
    const seed = await seedLive2DM0(ctx)
    const fixture = await seedLayerDocument(ctx, seed)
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
      const run = await startViaRoute(fixture, 'layer-agent-cancel')
      await blocked
      await ctx.services.agent.harness.interrupt(run.agentRunId)
      const settled = await terminalRun(ctx, run.agentRunId)
      expect(settled.status).toBe('cancelled')
      expect(ctx.services.live2dEditRuns.findByAgentRunId(run.agentRunId)).toBeNull()
    } finally {
      await ctx.close()
    }
  })

  it('surface sandbox timeouts and network denials as failed runs', async () => {
    for (const code of ['SANDBOX_TIMEOUT', 'SANDBOX_NETWORK_DENIED'] as const) {
      const app = await layerTestApp({ sandbox: failureSandbox(code) })
      const seed = await seedLive2DM0(app)
      const fixture = await seedLayerDocument(app, seed)
      const operations = defaultOperations()
      installProvider(
        app,
        routedGenerate({
          coordinator: coordinatorGenerate(fixture, operations),
          analyze: analyzeGenerate(),
          script: scriptGenerate(fixture, operations),
          verify: verifyGenerate()
        })
      )
      try {
        const started = await startViaRoute(fixture, `layer-agent-${code}`)
        const settled = await terminalRun(app, started.agentRunId)
        // 脚本子任务失败不再拖垮整单：承诺降级后协调者仍然产出候选，失败原因随候选展示。
        expect(settled.status).toBe('completed')
        const children = await app.services.agent.store.listChildRuns(started.agentRunId)
        const scriptRun = children.find((child) => child.definitionId === LIVE2D_LAYERS_SCRIPT_ID)
        expect(scriptRun).toBeDefined()
        const degradedBy = (settled.output as { degradedBy?: string[] } | null)?.degradedBy ?? []
        expect(degradedBy).toContain(scriptRun!.id)
        // 脚本失败导致验证阶段没有通过记录，按验证门禁不记录候选。
        expect(app.services.live2dEditRuns.findByAgentRunId(started.agentRunId)).toBeNull()
        const events = await app.services.agent.store.readEvents(scriptRun!.id, 0)
        const results = events.filter((event) => event.kind === 'tool.result')
        expect(results.some((event) => JSON.stringify(event.payload).includes(code))).toBe(true)
      } finally {
        await app.close()
      }
    }
  })

  it('shares the coordinator cost budget across children', async () => {
    const ctx = await layerTestApp()
    const seed = await seedLive2DM0(ctx)
    const fixture = await seedLayerDocument(ctx, seed)
    const operations = defaultOperations()
    installProvider(
      ctx,
      routedGenerate({
        coordinator: coordinatorGenerate(fixture, operations),
        analyze: (request) =>
          toolMessages(request).length === 0
            ? chatResult(
                '',
                [toolCall('budget-read', LAYER_DOCUMENT_READ_TOOL_ID, { documentId: fixture.documentId })],
                usage(900_000, 0)
              )
            : chatResult(
                JSON.stringify({
                  schemaVersion: 'live2d-layer-analysis/1',
                  findings: [],
                  summary: '高用量分析'
                })
              ),
        script: scriptGenerate(fixture, operations),
        verify: verifyGenerate()
      })
    )
    try {
      const started = await startViaRoute(fixture, 'layer-agent-budget')
      await terminalRun(ctx, started.agentRunId)
      const children = await ctx.services.agent.store.listChildRuns(started.agentRunId)
      expect(children.some((child) => child.errorCode === 'AGENT_BUDGET_ROLLOUT_BUDGET')).toBe(true)
      expect(ctx.services.live2dEditRuns.findByAgentRunId(started.agentRunId)).toBeNull()
    } finally {
      await ctx.close()
    }
  })

  it('rejects unknown operations before any candidate is recorded', async () => {
    const ctx = await layerTestApp()
    const seed = await seedLive2DM0(ctx)
    const fixture = await seedLayerDocument(ctx, seed)
    installProvider(
      ctx,
      routedGenerate({
        coordinator: () =>
          chatResult(
            JSON.stringify({
              intent: fixture.intent,
              operations: [{ type: 'explode_layer', layerId: 'l_face' }],
              evidence: { summary: '非法操作', previewAssetIds: [] }
            })
          )
      })
    )
    try {
      const started = await startViaRoute(fixture, 'layer-agent-unknown-op')
      const settled = await terminalRun(ctx, started.agentRunId)
      expect(settled.status).toBe('failed')
      expect(settled.errorCode).toBe('AGENT_OUTPUT_SCHEMA_INVALID')
      expect(ctx.services.live2dEditRuns.findByAgentRunId(started.agentRunId)).toBeNull()
    } finally {
      await ctx.close()
    }
  })

  it('denies tools against a changed base and never records a stale candidate', async () => {
    const ctx = await layerTestApp()
    const seed = await seedLive2DM0(ctx)
    const fixture = await seedLayerDocument(ctx, seed)
    const operations = defaultOperations()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let called!: () => void
    const firstCall = new Promise<void>((resolve) => {
      called = resolve
    })
    let phase = 0
    installProvider(
      ctx,
      routedGenerate({
        coordinator: (request) => {
          if (phase === 0) {
            phase = 1
            called()
            return gate.then(() =>
              chatResult('', [
                toolCall('base-read', LAYER_DOCUMENT_READ_TOOL_ID, { documentId: fixture.documentId })
              ])
            )
          }
          if (toolMessages(request).length === 0) {
            return chatResult('', [
              toolCall('base-read-2', LAYER_DOCUMENT_READ_TOOL_ID, { documentId: fixture.documentId })
            ])
          }
          return chatResult(
            JSON.stringify({
              intent: fixture.intent,
              operations,
              evidence: { summary: '文档已变更', previewAssetIds: [] }
            })
          )
        }
      })
    )
    try {
      const started = await startViaRoute(fixture, 'layer-agent-changed-base')
      await firstCall
      const current = ctx.services.live2dDocuments.get(fixture.documentId)
      ctx.services.live2dDocuments.applyEdit(
        fixture.documentId,
        {
          state: {
            ...fixture.state,
            items: fixture.state.items.map((item, index) => (index === 0 ? { ...item, opacity: 0.9 } : item))
          },
          source: 'manual',
          editRunId: null
        },
        current.rowVersion,
        IDS
      )
      release()
      const settled = await terminalRun(ctx, started.agentRunId)
      expect(settled.status).toBe('completed')
      const events = await ctx.services.agent.store.readEvents(started.agentRunId, 0)
      const denied = events.filter(
        (event) =>
          event.kind === 'tool.result' && JSON.stringify(event.payload).includes('TOOL_BASE_MISMATCH')
      )
      expect(denied.length).toBeGreaterThan(0)
      await ctx.services.live2dLayerAgent.reconcile()
      expect(ctx.services.live2dEditRuns.findByAgentRunId(started.agentRunId)).toBeNull()
    } finally {
      await ctx.close()
    }
  })
})

describe('live2d layer candidate finalizer', () => {
  it('ignores foreign layer ids and locked layers', async () => {
    const ctx = await layerTestApp()
    const seed = await seedLive2DM0(ctx)
    const fixture = await seedLayerDocument(ctx, seed)
    try {
      const foreign = insertCompletedRun({
        fixture,
        proposal: proposal(fixture, [{ type: 'set_visibility', layerId: 'l_other_version', visible: false }])
      })
      const locked = insertCompletedRun({
        fixture,
        proposal: proposal(fixture, [
          { type: 'set_visibility', layerId: fixture.lockedLayerId, visible: false }
        ])
      })
      const outOfScope = insertCompletedRun({
        fixture,
        proposal: proposal(fixture, [{ type: 'set_visibility', layerId: 'l_body', visible: false }])
      })
      const outOfScopeReorder = insertCompletedRun({
        fixture,
        proposal: proposal(fixture, [{ type: 'reorder_layer', layerId: 'l_body', toIndex: 0 }])
      })
      const outOfScopeRemove = insertCompletedRun({
        fixture,
        proposal: proposal(fixture, [{ type: 'remove_layer', layerId: 'l_mouth' }])
      })
      await ctx.services.live2dLayerAgent.reconcile()
      await ctx.services.live2dLayerAgent.reconcile()
      expect(ctx.services.live2dEditRuns.findByAgentRunId(foreign)).toBeNull()
      expect(ctx.services.live2dEditRuns.findByAgentRunId(locked)).toBeNull()
      expect(ctx.services.live2dEditRuns.findByAgentRunId(outOfScope)).toBeNull()
      expect(ctx.services.live2dEditRuns.findByAgentRunId(outOfScopeReorder)).toBeNull()
      expect(ctx.services.live2dEditRuns.findByAgentRunId(outOfScopeRemove)).toBeNull()
      expect(ctx.services.live2dEditRuns.listForDocument(fixture.documentId)).toEqual([])
    } finally {
      await ctx.close()
    }
  })

  it('records one candidate per completed run and skips a changed base', async () => {
    const ctx = await layerTestApp()
    const seed = await seedLive2DM0(ctx)
    const fixture = await seedLayerDocument(ctx, seed)
    try {
      const valid = insertCompletedRun({ fixture, proposal: proposal(fixture, defaultOperations()) })
      const stale = insertCompletedRun({
        fixture,
        proposal: proposal(fixture, defaultOperations()),
        baseContentHash: 'f'.repeat(64)
      })
      await ctx.services.live2dLayerAgent.reconcile()
      await ctx.services.live2dLayerAgent.reconcile()
      const candidates = ctx.services.live2dEditRuns.listForDocument(fixture.documentId)
      expect(candidates).toHaveLength(1)
      expect(candidates[0]?.agentRunId).toBe(valid)
      expect(ctx.services.live2dEditRuns.findByAgentRunId(stale)).toBeNull()
      expect(candidates[0]?.beforeAssetIds).toHaveLength(1)
      expect(candidates[0]?.afterAssetIds).toHaveLength(1)
    } finally {
      await ctx.close()
    }
  })

  it('rejects a candidate when verifier children fail and records the skip reason', async () => {
    const ctx = await layerTestApp()
    const seed = await seedLive2DM0(ctx)
    const fixture = await seedLayerDocument(ctx, seed)
    try {
      const runId = insertCompletedRun({ fixture, proposal: proposal(fixture, defaultOperations()) })
      const failedVerify = {
        schemaVersion: 'live2d-layer-verification/1',
        passed: false,
        checks: [{ id: 'operations.valid', status: 'fail', message: '验证失败' }],
        visualDelta: { changedAreaRatio: 0.1, edgesContinuous: false, observed: '边界断裂' },
        summary: '验证未通过'
      }
      ctx.db
        .prepare(
          "update agent_runs set output_json = ? where parent_run_id = ? and definition_id = 'live2d.layers.verify'"
        )
        .run(
          JSON.stringify({
            kind: 'child_result',
            resultSchema: 'live2d-layer-verification/1',
            resultHash: hashCanonical(failedVerify),
            payload: failedVerify
          }),
          runId
        )
      await ctx.services.live2dLayerAgent.reconcile()
      expect(ctx.services.live2dEditRuns.findByAgentRunId(runId)).toBeNull()
      const audits = ctx.db
        .prepare(
          "select metadata_json from audit_events where action = 'live2d_layer_agent.finalize_skipped'"
        )
        .all() as Array<{ metadata_json: string }>
      expect(audits.some((entry) => entry.metadata_json.includes('verify_not_passed'))).toBe(true)
    } finally {
      await ctx.close()
    }
  })

  it('records a degraded candidate with the failed child ids in its context', async () => {
    const ctx = await layerTestApp()
    const seed = await seedLive2DM0(ctx)
    const fixture = await seedLayerDocument(ctx, seed)
    try {
      const runId = insertCompletedRun({
        fixture,
        proposal: {
          ...proposal(fixture, defaultOperations()),
          degradedBy: ['arun_analyze_failed', 'arun_verify_failed']
        }
      })
      await ctx.services.live2dLayerAgent.reconcile()
      const candidate = ctx.services.live2dEditRuns.findByAgentRunId(runId)
      expect(candidate).not.toBeNull()
      expect(candidate?.context).toMatchObject({
        degradedBy: ['arun_analyze_failed', 'arun_verify_failed']
      })
    } finally {
      await ctx.close()
    }
  })

  it('compares the echoed intent after trimming and collapsing whitespace', async () => {
    const ctx = await layerTestApp()
    const seed = await seedLive2DM0(ctx)
    const fixture = await seedLayerDocument(ctx, seed)
    try {
      const runId = insertCompletedRun({
        fixture,
        proposal: {
          ...proposal(fixture, defaultOperations()),
          intent: `  ${fixture.intent}  `
        }
      })
      await ctx.services.live2dLayerAgent.reconcile()
      expect(ctx.services.live2dEditRuns.findByAgentRunId(runId)).not.toBeNull()
    } finally {
      await ctx.close()
    }
  })

  it('refuses candidates whose resulting layer document fails validation', async () => {
    const ctx = await layerTestApp()
    const seed = await seedLive2DM0(ctx)
    const fixture = await seedLayerDocument(ctx, seed)
    try {
      const broken = insertCompletedRun({
        fixture,
        proposal: proposal(fixture, [{ type: 'remove_layer', layerId: 'l_eyes' }])
      })
      await ctx.services.live2dLayerAgent.reconcile()
      expect(ctx.services.live2dEditRuns.findByAgentRunId(broken)).toBeNull()
      expect(ctx.services.live2dEditRuns.listForDocument(fixture.documentId)).toEqual([])
    } finally {
      await ctx.close()
    }
  })

  it('accepts run-generated replacement pixels and rejects uploads, wrong sizes and JPEG', async () => {
    const ctx = await layerTestApp()
    const seed = await seedLive2DM0(ctx)
    const fixture = await seedLayerDocument(ctx, seed)
    try {
      const validRunId = newId('agentRun')
      const validAssetId = await generatedAsset(fixture, validRunId, 320, 480)
      const valid = insertCompletedRun({
        fixture,
        runId: validRunId,
        proposal: proposal(fixture, [
          {
            type: 'replace_layer_pixels',
            layerId: 'l_face',
            assetId: validAssetId,
            width: 320,
            height: 480
          }
        ])
      })

      const uploadRunId = newId('agentRun')
      const uploadAssetId = await uploadedAsset(fixture, 320, 480)
      const upload = insertCompletedRun({
        fixture,
        runId: uploadRunId,
        proposal: proposal(fixture, [
          {
            type: 'replace_layer_pixels',
            layerId: 'l_face',
            assetId: uploadAssetId,
            width: 320,
            height: 480
          }
        ])
      })

      const wrongSizeRunId = newId('agentRun')
      const wrongSizeAssetId = await generatedAsset(fixture, wrongSizeRunId, 64, 96)
      const wrongSize = insertCompletedRun({
        fixture,
        runId: wrongSizeRunId,
        proposal: proposal(fixture, [
          {
            type: 'replace_layer_pixels',
            layerId: 'l_face',
            assetId: wrongSizeAssetId,
            width: 64,
            height: 96
          }
        ])
      })

      const jpegRunId = newId('agentRun')
      const jpegAssetId = await generatedJpegAsset(fixture, jpegRunId, 320, 480)
      const jpeg = insertCompletedRun({
        fixture,
        runId: jpegRunId,
        proposal: proposal(fixture, [
          {
            type: 'replace_layer_pixels',
            layerId: 'l_face',
            assetId: jpegAssetId,
            width: 320,
            height: 480
          }
        ])
      })

      await ctx.services.live2dLayerAgent.reconcile()
      const candidate = await waitFor(() => ctx.services.live2dEditRuns.findByAgentRunId(valid))
      expect(live2dLayerDocumentStateSchema.parse(candidate.candidateState).items).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: 'l_face', pixelAssetId: validAssetId })])
      )
      expect(ctx.services.live2dEditRuns.findByAgentRunId(upload)).toBeNull()
      expect(ctx.services.live2dEditRuns.findByAgentRunId(wrongSize)).toBeNull()
      expect(ctx.services.live2dEditRuns.findByAgentRunId(jpeg)).toBeNull()
    } finally {
      await ctx.close()
    }
  })

  it('allows adding a layer outside the target set when its assets match the new bbox', async () => {
    const ctx = await layerTestApp()
    const seed = await seedLive2DM0(ctx)
    const fixture = await seedLayerDocument(ctx, seed)
    try {
      const runId = newId('agentRun')
      const previewAssetId = await generatedAsset(fixture, runId, 64, 96)
      const pixelAssetId = await generatedAsset(fixture, runId, 64, 96)
      const added = insertCompletedRun({
        fixture,
        runId,
        proposal: proposal(fixture, [
          {
            type: 'add_layer',
            layer: {
              id: 'l_hair',
              name: 'new hair',
              role: 'hair_front',
              bbox: [0, 0, 64, 96],
              visible: true,
              opacity: 1,
              blendMode: 'normal',
              previewAssetId,
              pixelAssetId,
              locked: false
            }
          }
        ])
      })
      await ctx.services.live2dLayerAgent.reconcile()
      const candidate = await waitFor(() => ctx.services.live2dEditRuns.findByAgentRunId(added))
      const state = live2dLayerDocumentStateSchema.parse(candidate.candidateState)
      expect(state.items.find((item) => item.id === 'l_hair')).toMatchObject({
        previewAssetId,
        pixelAssetId
      })
    } finally {
      await ctx.close()
    }
  })

  it('ignores evidence whose preview assets were not produced by this run', async () => {
    const ctx = await layerTestApp()
    const seed = await seedLive2DM0(ctx)
    const fixture = await seedLayerDocument(ctx, seed)
    try {
      const evidenceAssetId = await uploadedAsset(fixture, 64, 96)
      const runId = insertCompletedRun({
        fixture,
        proposal: proposal(fixture, defaultOperations(), {
          summary: '未经验证的上传证据',
          previewAssetIds: [evidenceAssetId]
        })
      })
      await ctx.services.live2dLayerAgent.reconcile()
      expect(ctx.services.live2dEditRuns.findByAgentRunId(runId)).toBeNull()
    } finally {
      await ctx.close()
    }
  })

  it('marks a preview stale when the document changes before acceptance', async () => {
    const ctx = await layerTestApp()
    const seed = await seedLive2DM0(ctx)
    const fixture = await seedLayerDocument(ctx, seed)
    try {
      const runId = insertCompletedRun({ fixture, proposal: proposal(fixture, defaultOperations()) })
      await ctx.services.live2dLayerAgent.reconcile()
      const candidate = await waitFor(() => ctx.services.live2dEditRuns.findByAgentRunId(runId))
      const current = ctx.services.live2dDocuments.get(fixture.documentId)
      const edited = ctx.services.live2dDocuments.applyEdit(
        fixture.documentId,
        {
          state: {
            ...fixture.state,
            items: fixture.state.items.map((item, index) => (index === 0 ? { ...item, opacity: 0.8 } : item))
          },
          source: 'manual',
          editRunId: null
        },
        current.rowVersion,
        IDS
      )
      const code = await rejectedCode(async () => {
        ctx.services.live2dEditRuns.accept(fixture.documentId, candidate.id, edited.rowVersion, IDS)
      })
      expect(code).toBe('LIVE2D_EDIT_RUN_STALE')
    } finally {
      await ctx.close()
    }
  })
})
