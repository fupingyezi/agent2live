import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import { describe, expect, it, vi } from 'vitest'
import {
  LIVE2D_LAYER_AGENT_PROPOSAL_SCHEMA,
  cutPathHashOf,
  hashCanonical,
  isTerminalRunStatus,
  live2dLayerAgentProposalSchema,
  live2dLayerDocumentStateSchema,
  newId,
  sha256Hex,
  type LayerOperation,
  type Live2DLayerDocumentState
} from '@agent2live/contracts'
import { toolSpecOfHandle, type SkillFile, type SkillStore } from '@agent2live/agent-runtime'
import type { ChatProvider, ChatRequest, ChatResult, ChatToolCall } from '@agent2live/providers'
import {
  LAYER_DOCUMENT_READ_TOOL_ID,
  LAYER_PREVIEW_TOOL_ID,
  LAYER_SELECTION_INSPECT_TOOL_ID,
  createLayerAgentToolHandles,
  inspectSelectionMask,
  readLayerDocumentSummary,
  validatePreviewOperations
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

const ANALYZE_PREFIX = 'You are a read-only Live2D layer analyst'

const SCRIPT_PREFIX = 'You are the Live2D layer operation author'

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

function layerTestApp(): Promise<TestApp> {
  return createTestApp({ skillStore: layerSkillStore() })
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

async function patternPng(
  width: number,
  height: number,
  paint: (x: number, y: number) => { r: number; g: number; b: number; alpha?: number }
): Promise<Buffer> {
  const data = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const color = paint(x, y)
      const offset = (y * width + x) * 4
      data[offset] = color.r
      data[offset + 1] = color.g
      data[offset + 2] = color.b
      data[offset + 3] = color.alpha ?? 255
    }
  }
  return sharp(data, { raw: { width, height, channels: 4 } })
    .png()
    .toBuffer()
}

async function seedPixelAssets(
  upload: (bytes: Buffer, name: string) => Promise<{ id: string }>,
  layers: readonly { id: string; color: { r: number; g: number; b: number } }[],
  target: Map<string, string>
): Promise<void> {
  for (const layer of layers) {
    const bytes =
      layer.id === 'l_face'
        ? await patternPng(320, 480, (x) => (x < 40 ? { r: 220, g: 60, b: 60 } : { r: 60, g: 80, b: 220 }))
        : await png(320, 480, layer.color)
    target.set(layer.id, (await upload(bytes, `${layer.id}-pixels.png`)).id)
  }
}

async function seedMaskBytes(): Promise<Buffer> {
  return sharp({
    create: { width: 320, height: 480, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } }
  })
    .composite([{ input: await png(40, 60, { r: 255, g: 255, b: 255 }), left: 20, top: 30 }])
    .png()
    .toBuffer()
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
  const pixelAssets = new Map<string, string>()
  for (const layer of layers) {
    const bytes = await png(64, 96, layer.color)
    const asset = await upload(bytes, `${layer.id}.png`)
    previewBytes.set(asset.id, bytes)
    assets.set(layer.id, asset.id)
  }
  await seedPixelAssets(upload, layers, pixelAssets)
  const bindingBytes = await png(320, 480, { r: 250, g: 10, b: 10 })
  const binding = await upload(bindingBytes, 'binding-ready.psd.png')
  const maskBytes = await seedMaskBytes()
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
      pixelAssetId: pixelAssets.get(layer.id),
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

function installProvider(ctx: TestApp, generate: ChatGenerate): void {
  const provider: ChatProvider = {
    kind: 'chat',
    async generate(request, providerContext) {
      return generate(request, providerContext)
    }
  }
  vi.spyOn(ctx.services.providerRegistry, 'chat').mockResolvedValue(provider)
}

function blockingGenerate(): ChatGenerate {
  return (_request, context) =>
    new Promise<ChatResult>((_resolve, reject) => {
      const onAbort = () => reject(new Error('aborted'))
      if (context.signal?.aborted === true) {
        onAbort()
        return
      }
      context.signal?.addEventListener('abort', onAbort, { once: true })
    })
}

function analyzeGenerate(): ChatGenerate {
  return () =>
    chatResult(
      JSON.stringify({
        schemaVersion: 'live2d-layer-analysis/2',
        findings: [{ category: 'selection', detail: '选区覆盖眼睛与脸层', confidence: 0.9 }],
        occlusions: [],
        summary: '分析完成'
      })
    )
}

function splitOperationsOf(fixture: Fixture, fragments: Array<Record<string, unknown>>): LayerOperation[] {
  const face = fixture.state.items.find((item) => item.id === 'l_face')!
  const [first, second] = fragments
  if (!first || !second) return []
  const width = face.bbox[2] - face.bbox[0]
  const height = face.bbox[3] - face.bbox[1]
  return [
    {
      type: 'replace_layer_pixels',
      layerId: 'l_face',
      assetId: String(first.pixelAssetId),
      previewAssetId: String(first.previewAssetId),
      width,
      height
    },
    {
      type: 'add_layer',
      layer: {
        id: 'l_face_split_b',
        name: 'l_face split b',
        role: 'other',
        bbox: face.bbox,
        visible: face.visible,
        opacity: face.opacity,
        blendMode: face.blendMode,
        previewAssetId: String(second.previewAssetId),
        pixelAssetId: String(second.pixelAssetId),
        locked: false
      }
    },
    { type: 'reorder_layer', layerId: 'l_face_split_b', toIndex: 2 }
  ]
}

function scriptGenerate(fixture: Fixture): ChatGenerate {
  let seq = 0
  return (request) => {
    const messages = toolMessages(request)
    if (messages.length === 0) {
      seq += 1
      return chatResult('', [
        toolCall(`script-${seq}`, 'layer.intersect_mask', {
          documentId: fixture.documentId,
          layerId: 'l_face',
          maskAssetId: fixture.maskAssetId,
          selectionLayerId: fixture.selectionLayerId
        })
      ])
    }
    const intersection = messages[0]?.value
    const intersectionOutput =
      intersection?.ok === true && intersection.output !== null && typeof intersection.output === 'object'
        ? (intersection.output as Record<string, unknown>)
        : null
    if (intersectionOutput === null) return chatResult('选区求交失败，无法生成可用补丁')
    if (messages.length === 1) {
      seq += 1
      return chatResult('', [
        toolCall(`script-${seq}`, 'layer.split_by_color', {
          documentId: fixture.documentId,
          layerId: 'l_face',
          maskAssetId: String(intersectionOutput.maskAssetId),
          strategy: 'ciede2000',
          threshold: 6,
          initCluster: 4,
          minRegionArea: 0,
          featherRadius: 0
        })
      ])
    }
    const split = messages[1]?.value
    const splitOutput =
      split?.ok === true && split.output !== null && typeof split.output === 'object'
        ? (split.output as Record<string, unknown>)
        : null
    if (splitOutput === null) return chatResult('色差拆分失败，返回空操作')
    const fragments = Array.isArray(splitOutput.fragments)
      ? (splitOutput.fragments as Array<Record<string, unknown>>)
      : []
    const operations = splitOperationsOf(fixture, fragments)
    if (messages.length === 2) {
      seq += 1
      return chatResult('', [
        toolCall(`script-${seq}`, 'layer.preview', {
          documentId: fixture.documentId,
          operations
        })
      ])
    }
    const preview = messages[2]?.value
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
        schemaVersion: 'live2d-layer-script/3',
        operations,
        previewAssetIds,
        summary: '宿主算子拆分与预览完成'
      })
    )
  }
}

function analysisPayload(): Record<string, unknown> {
  return {
    schemaVersion: 'live2d-layer-analysis/2',
    findings: [{ category: 'selection', detail: '选区覆盖眼睛与脸层', confidence: 0.9 }],
    occlusions: [],
    summary: '分析完成'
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
  analyze?: ChatGenerate
  script?: ChatGenerate
  verify?: ChatGenerate
  onRequest?: (kind: 'analyze' | 'script' | 'verify' | 'other', request: ChatRequest) => void
}): ChatGenerate {
  return (request, context) => {
    const system = systemOf(request)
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

function insertVerifyChildren(fixture: Fixture, runId: string, now: number): void {
  const verifyPayload = {
    schemaVersion: 'live2d-layer-verification/1',
    passed: true,
    checks: [{ id: 'operations.valid', status: 'pass', message: 'fixture verify' }],
    visualDelta: { changedAreaRatio: 0, edgesContinuous: true, observed: 'fixture' },
    summary: 'fixture verify passed'
  }
  for (const slot of ['verify.visual', 'verify.semantic'] as const) {
    const verifySessionId = newId('agentSession')
    const verifyRunId = newId('agentRun')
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
        hashCanonical({ verifyRunId, slot }),
        JSON.stringify({ input: { slot }, baseHashes: {}, snapshotRef: null }),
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
  }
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
  insertVerifyChildren(fixture, runId, now)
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

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function assetIdsFromRecords(items: unknown, key: string): string[] {
  if (!Array.isArray(items)) return []
  const ids: string[] = []
  for (const item of items) {
    if (item === null || typeof item !== 'object') continue
    const value = nonEmptyString((item as Record<string, unknown>)[key])
    if (value !== null) ids.push(value)
  }
  return ids
}

function assetIdsInOutput(output: unknown): string[] {
  if (output === null || typeof output !== 'object' || Array.isArray(output)) return []
  const record = output as Record<string, unknown>
  const direct = ['beforeAssetId', 'afterAssetId', 'assetId', 'overlayAssetId']
    .map((key) => nonEmptyString(record[key]))
    .filter((value): value is string => value !== null)
  return [
    ...direct,
    ...assetIdsFromRecords(record.fragments, 'previewAssetId'),
    ...assetIdsFromRecords(record.outputs, 'assetId')
  ]
}

function childRunIdsOf(event: { payload: unknown }): string[] {
  const payload = event.payload as { children?: Array<{ childRunId?: unknown }> }
  return (payload.children ?? [])
    .map((child) => child.childRunId)
    .filter((id): id is string => typeof id === 'string')
}

async function collectToolImageAssets(app: TestApp, runId: string): Promise<Set<string>> {
  const ids = new Set<string>()
  const runIds = [runId]
  for (let index = 0; index < runIds.length; index += 1) {
    for (const event of await app.services.agent.store.readEvents(runIds[index]!, 0)) {
      if (event.kind === 'pipeline.stage.completed') {
        runIds.push(...childRunIdsOf(event))
        continue
      }
      if (event.kind !== 'tool.result') continue
      const output = (event.payload as { result?: { output?: unknown } }).result?.output
      for (const assetId of assetIdsInOutput(output)) ids.add(assetId)
    }
  }
  return ids
}

function allowedImageHashesFor(
  app: TestApp,
  fixture: Fixture,
  toolImageAssetIds: ReadonlySet<string>
): Set<string> {
  return new Set<string>([
    sha256Hex(fixture.maskBytes),
    ...fixture.targetLayerIds.map((layerId) => {
      const assetId = fixture.state.items.find((item) => item.id === layerId)!.previewAssetId
      return sha256Hex(fixture.previewBytes.get(assetId)!)
    }),
    ...[...toolImageAssetIds].map((assetId) => sha256Hex(app.services.assets.openContent(assetId).bytes))
  ])
}

async function assertRuntimeImagesAllowed(
  app: TestApp,
  fixture: Fixture,
  runId: string,
  requests: readonly ChatRequest[]
): Promise<void> {
  const allowed = allowedImageHashesFor(app, fixture, await collectToolImageAssets(app, runId))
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
        expect(allowed.has(hash)).toBe(true)
      }
    }
  }
}

async function seedOcclusionFixture(app: TestApp, seed: Live2DM0Seed, fixture: Fixture): Promise<void> {
  const prep = app.services.live2dDocuments.get(seed.documentIds.preparation)
  app.services.live2dDocuments.applyEdit(
    prep.id,
    { state: { boardArtAssetId: seed.primaryArtworkAssetId }, source: 'manual', editRunId: null },
    prep.rowVersion,
    IDS
  )
  const referenceBytes = await patternPng(320, 480, (x) =>
    x < 160 ? { r: 80, g: 120, b: 200 } : { r: 0, g: 0, b: 0, alpha: 0 }
  )
  const referenceAsset = await app.services.assets.ingestUpload({
    bytes: referenceBytes,
    declaredMime: 'image/png',
    originalName: 'eyes-partial.png',
    requestId: IDS.requestId,
    traceId: IDS.traceId
  })
  const edited = app.services.live2dDocuments.applyEdit(
    fixture.documentId,
    {
      state: {
        ...fixture.state,
        items: fixture.state.items.map((item) =>
          item.id === 'l_eyes'
            ? { ...item, previewAssetId: referenceAsset.asset.id, pixelAssetId: referenceAsset.asset.id }
            : item
        )
      },
      source: 'manual',
      editRunId: null
    },
    fixture.rowVersion,
    IDS
  )
  fixture.rowVersion = edited.rowVersion
  fixture.stateHash = edited.contentHash
  fixture.state = live2dLayerDocumentStateSchema.parse(edited.state)
  fixture.previewBytes.set(referenceAsset.asset.id, referenceBytes)
}

function occlusionRouteGenerate(): ChatGenerate {
  return () =>
    chatResult(
      JSON.stringify({
        schemaVersion: 'live2d-layer-analysis/2',
        findings: [],
        occlusions: [
          {
            targetLayerId: 'l_face',
            referenceLayerId: 'l_eyes',
            relation: 'target_front_of_reference',
            frontRegion: 'overlap',
            missingPixels: 'none',
            confidence: 0.9,
            evidence: '沿 l_eyes 的轮廓切'
          }
        ],
        summary: '分析完成'
      })
    )
}

function occlusionScriptGenerate(fixture: Fixture): ChatGenerate {
  let seq = 0
  let operations: LayerOperation[] = []
  return (request) => {
    const messages = toolMessages(request)
    if (messages.length === 0) {
      seq += 1
      return chatResult('', [
        toolCall(`occ-script-${seq}`, 'layer.reference', {
          documentId: fixture.documentId,
          region: [0, 0, 320, 480]
        })
      ])
    }
    if (messages.length === 1) {
      if (messages[0]?.value?.ok !== true) return chatResult('原画参考失败，返回空操作')
      seq += 1
      return chatResult('', [
        toolCall(`occ-script-${seq}`, 'layer.split_by_occlusion', {
          documentId: fixture.documentId,
          layerId: 'l_face',
          referenceLayerId: 'l_eyes',
          frontRegion: 'overlap',
          featherRadius: 0,
          minRegionArea: 0
        })
      ])
    }
    const split = messages[1]?.value
    const splitOutput =
      split?.ok === true && split.output !== null && typeof split.output === 'object'
        ? (split.output as Record<string, unknown>)
        : null
    if (splitOutput === null) return chatResult('遮挡拆分失败，返回空操作')
    const fragments = Array.isArray(splitOutput.fragments)
      ? (splitOutput.fragments as Array<Record<string, unknown>>)
      : []
    if (messages.length === 2) {
      operations = splitOperationsOf(fixture, fragments)
      seq += 1
      return chatResult('', [
        toolCall(`occ-script-${seq}`, 'layer.preview', {
          documentId: fixture.documentId,
          operations
        })
      ])
    }
    const preview = messages[2]?.value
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
        schemaVersion: 'live2d-layer-script/3',
        operations,
        previewAssetIds,
        boundaryBasis: [
          {
            targetLayerId: 'l_face',
            referenceLayerId: 'l_eyes',
            frontRegion: 'overlap',
            basis: '沿 l_eyes 的轮廓切'
          }
        ],
        summary: '按参照轮廓遮挡拆分完成'
      })
    )
  }
}

describe('live2d layer optimize runtime', () => {
  it('accepts full target layers without a pixel selection mask', async () => {
    const app = await layerTestApp()
    const seed = await seedLive2DM0(app)
    const fixture = await seedLayerDocument(app, seed)
    installProvider(app, blockingGenerate())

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
    installProvider(app, blockingGenerate())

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

  it('runs the pipeline workflow and records exactly one AI candidate', async () => {
    const app = await layerTestApp()
    const seed = await seedLive2DM0(app)
    const fixture = await seedLayerDocument(app, seed)
    const requests: ChatRequest[] = []
    installProvider(
      app,
      routedGenerate({
        analyze: analyzeGenerate(),
        script: scriptGenerate(fixture),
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
      expect(candidate.evidence).not.toHaveProperty('sandboxRunId')
      expect(candidate.beforeAssetIds).toHaveLength(1)
      expect(candidate.afterAssetIds).toHaveLength(1)
      const candidateState = live2dLayerDocumentStateSchema.parse(candidate.candidateState)
      const faceItem = candidateState.items.find((item) => item.id === 'l_face')
      expect(faceItem?.pixelAssetId).toBeDefined()
      expect(faceItem?.pixelAssetId).not.toBe(
        fixture.state.items.find((item) => item.id === 'l_face')?.pixelAssetId
      )
      expect(candidateState.items.find((item) => item.id === 'l_face_split_b')).toMatchObject({
        role: 'other',
        locked: false,
        bbox: [0, 0, 320, 480]
      })
      expect(candidateState.items).toHaveLength(fixture.state.items.length + 1)

      const children = await app.services.agent.store.listChildRuns(started.agentRunId)
      const scriptRun = children.find((child) => child.definitionId === LIVE2D_LAYERS_SCRIPT_ID)!
      const scriptEvents = await app.services.agent.store.readEvents(scriptRun.id, 0)
      const requestedTools = scriptEvents
        .filter((event) => event.kind === 'tool.call.requested')
        .map((event) => (event.payload as { call?: { name?: string } }).call?.name ?? '')
      expect(requestedTools).toEqual(
        expect.arrayContaining(['layer.intersect_mask', 'layer.split_by_color', 'layer.preview'])
      )
      expect(requestedTools.some((name) => name.startsWith('sandbox.'))).toBe(false)
      const verifyRuns = children.filter((child) => child.definitionId === LIVE2D_LAYERS_VERIFY_ID)
      expect(verifyRuns).toHaveLength(2)

      const untouched = app.services.live2dDocuments.get(fixture.documentId)
      expect(untouched.contentHash).toBe(fixture.stateHash)
      expect(untouched.rowVersion).toBe(fixture.rowVersion)

      const kinds = await eventKinds(app, started.agentRunId)
      for (const kind of ['pipeline.stage.started', 'pipeline.stage.completed', 'proposal']) {
        expect(kinds).toContain(kind)
      }
      expect(kinds).not.toContain('assistant.message')
      expect(kinds).not.toContain('tool.result')
      const proposalEvent = (await app.services.agent.store.readEvents(started.agentRunId, 0)).find(
        (event) => event.kind === 'proposal'
      )
      expect(proposalEvent?.payload).toMatchObject({ proposalSchema: LIVE2D_LAYER_AGENT_PROPOSAL_SCHEMA })
      const proposalPayload = proposalEvent?.payload as { payload?: unknown } | undefined
      expect(live2dLayerAgentProposalSchema.safeParse(proposalPayload?.payload).success).toBe(true)

      await assertRuntimeImagesAllowed(app, fixture, started.agentRunId, requests)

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
        analyze: analyzeGenerate(),
        script: () =>
          chatResult(
            JSON.stringify({
              schemaVersion: 'live2d-layer-script/3',
              operations: [],
              previewAssetIds: [],
              summary: '没有可应用改动'
            })
          ),
        verify: verifyGenerate()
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
            return {
              beforeAssetId: 'ast_before',
              afterAssetId: 'ast_after',
              width: 1,
              height: 1,
              layerPreviews: []
            }
          }
        },
        async generateAsset() {
          throw new Error('not executed')
        }
      })
      const preview = handles.find((handle) => handle.id === LAYER_PREVIEW_TOOL_ID)!
      const spec = toolSpecOfHandle(preview)!
      const runScope = { kind: 'live2dDocument', id: fixture.documentId }
      expect(
        await rejectedCode(async () =>
          validatePreviewOperations(ctx.services.assets, fixture.state, [
            { type: 'set_visibility', layerId: 'l_absent', visible: false }
          ])
        )
      ).toBe('LAYER_OPERATION_INVALID')
      expect(() =>
        validatePreviewOperations(ctx.services.assets, fixture.state, defaultOperations())
      ).not.toThrow()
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
      expect(
        await rejectedCode(async () =>
          validatePreviewOperations(ctx.services.assets, fixture.state, [
            {
              type: 'add_layer',
              layer: {
                ...newLayer,
                id: 'l_added',
                previewAssetId: newLayer.previewAssetId,
                bbox: [0, 0, 16, 16]
              }
            }
          ])
        )
      ).toBe('ASSET_INVALID')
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

  it('aborts a runaway child tool loop at the shared token budget boundary', async () => {
    const app = await layerTestApp()
    const seed = await seedLive2DM0(app)
    const fixture = await seedLayerDocument(app, seed)
    const operations = defaultOperations()
    let seq = 0
    installProvider(
      app,
      routedGenerate({
        analyze: () => {
          seq += 1
          return chatResult(
            '',
            [toolCall(`step-${seq}`, LAYER_DOCUMENT_READ_TOOL_ID, { documentId: fixture.documentId })],
            usage(300_000, 0)
          )
        },
        script: scriptGenerate(fixture),
        verify: verifyGenerate()
      })
    )
    try {
      const started = await startViaRoute(fixture, 'layer-agent-runaway-tools')
      const settled = await terminalRun(app, started.agentRunId)
      expect(settled.status).toBe('failed')
      expect(settled.errorCode).toBe('AGENT_BUDGET_ROLLOUT_BUDGET')
      const children = await app.services.agent.store.listChildRuns(started.agentRunId)
      expect(children.some((child) => child.errorCode === 'AGENT_BUDGET_ROLLOUT_BUDGET')).toBe(true)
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
  it('shares the pipeline rollout budget across children', async () => {
    const ctx = await layerTestApp()
    const seed = await seedLive2DM0(ctx)
    const fixture = await seedLayerDocument(ctx, seed)
    const operations = defaultOperations()
    installProvider(
      ctx,
      routedGenerate({
        analyze: (request) =>
          toolMessages(request).length === 0
            ? chatResult(
                '',
                [toolCall('budget-read', LAYER_DOCUMENT_READ_TOOL_ID, { documentId: fixture.documentId })],
                usage(900_000, 0)
              )
            : chatResult(
                JSON.stringify({
                  schemaVersion: 'live2d-layer-analysis/2',
                  findings: [],
                  occlusions: [],
                  summary: '高用量分析'
                })
              ),
        script: scriptGenerate(fixture),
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
        analyze: analyzeGenerate(),
        script: () =>
          chatResult(
            JSON.stringify({
              schemaVersion: 'live2d-layer-script/3',
              operations: [{ type: 'explode_layer', layerId: 'l_face' }],
              previewAssetIds: [],
              summary: '非法操作'
            })
          ),
        verify: verifyGenerate()
      })
    )
    try {
      const started = await startViaRoute(fixture, 'layer-agent-unknown-op')
      const settled = await terminalRun(ctx, started.agentRunId)
      expect(settled.status).toBe('completed')
      const children = await ctx.services.agent.store.listChildRuns(started.agentRunId)
      const scriptRun = children.find((child) => child.definitionId === LIVE2D_LAYERS_SCRIPT_ID)
      expect(scriptRun?.errorCode).toBe('AGENT_OUTPUT_SCHEMA_INVALID')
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
        analyze: (request) => {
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
          return chatResult(JSON.stringify(analysisPayload()))
        },
        script: scriptGenerate(fixture),
        verify: verifyGenerate()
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
      const children = await ctx.services.agent.store.listChildRuns(started.agentRunId)
      let denied = false
      for (const runId of [started.agentRunId, ...children.map((child) => child.id)]) {
        const events = await ctx.services.agent.store.readEvents(runId, 0)
        if (events.some((event) => JSON.stringify(event.payload).includes('TOOL_BASE_MISMATCH'))) {
          denied = true
        }
      }
      expect(denied).toBe(true)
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

describe('live2d layer introduced-layer scope', () => {
  it('allows follow-up operations on a layer introduced by the same proposal', async () => {
    const ctx = await layerTestApp()
    const seed = await seedLive2DM0(ctx)
    const fixture = await seedLayerDocument(ctx, seed)
    try {
      const runId = newId('agentRun')
      const previewAssetId = await generatedAsset(fixture, runId, 64, 96)
      const pixelAssetId = await generatedAsset(fixture, runId, 64, 96)
      const replacement = await generatedAsset(fixture, runId, 64, 96)
      const accepted = insertCompletedRun({
        fixture,
        runId,
        proposal: proposal(fixture, [
          {
            type: 'add_layer',
            layer: {
              id: 'l_new_split',
              name: 'new split',
              role: 'other',
              bbox: [0, 0, 64, 96],
              visible: true,
              opacity: 1,
              blendMode: 'normal',
              previewAssetId,
              pixelAssetId,
              locked: false
            }
          },
          {
            type: 'replace_layer_pixels',
            layerId: 'l_new_split',
            assetId: replacement,
            previewAssetId: replacement,
            width: 64,
            height: 96
          },
          { type: 'reorder_layer', layerId: 'l_new_split', toIndex: 0 }
        ])
      })
      await ctx.services.live2dLayerAgent.reconcile()
      const candidate = await waitFor(() => ctx.services.live2dEditRuns.findByAgentRunId(accepted))
      expect(live2dLayerDocumentStateSchema.parse(candidate.candidateState).items[0]).toMatchObject({
        id: 'l_new_split',
        pixelAssetId: replacement
      })
    } finally {
      await ctx.close()
    }
  })
})

describe('live2d layer operator failure handling', () => {
  it('surfaces host operator errors without recording a candidate or starting verify', async () => {
    const app = await layerTestApp()
    const seed = await seedLive2DM0(app)
    const fixture = await seedLayerDocument(app, seed)
    const script: ChatGenerate = (request) => {
      const messages = toolMessages(request)
      if (messages.length === 0) {
        return chatResult('', [
          toolCall('split-locked', 'layer.split_by_color', {
            documentId: fixture.documentId,
            layerId: fixture.lockedLayerId,
            maskAssetId: null,
            strategy: 'luma',
            threshold: 10
          })
        ])
      }
      return chatResult(
        JSON.stringify({
          schemaVersion: 'live2d-layer-script/3',
          operations: [],
          previewAssetIds: [],
          summary: '算子失败，未生成操作'
        })
      )
    }
    installProvider(
      app,
      routedGenerate({
        analyze: analyzeGenerate(),
        script,
        verify: verifyGenerate()
      })
    )
    try {
      const started = await startViaRoute(fixture, 'layer-agent-operator-error')
      const settled = await terminalRun(app, started.agentRunId)
      expect(settled.status).toBe('completed')
      expect(app.services.live2dEditRuns.findByAgentRunId(started.agentRunId)).toBeNull()
      const children = await app.services.agent.store.listChildRuns(started.agentRunId)
      expect(children.some((child) => child.definitionId === LIVE2D_LAYERS_VERIFY_ID)).toBe(false)
      const scriptRun = children.find((child) => child.definitionId === LIVE2D_LAYERS_SCRIPT_ID)
      expect(scriptRun).toBeDefined()
      const results = (await app.services.agent.store.readEvents(scriptRun!.id, 0)).filter(
        (event) => event.kind === 'tool.result'
      )
      expect(results.some((event) => JSON.stringify(event.payload).includes('LAYER_OPERATION_INVALID'))).toBe(
        true
      )
    } finally {
      await app.close()
    }
  })
})

describe('live2d layer validate gating', () => {
  it('blocks invalid asset provenance and wrong dimensions in validate before verify runs', async () => {
    const app = await layerTestApp()
    const seed = await seedLive2DM0(app)
    const fixture = await seedLayerDocument(app, seed)
    const uploaded = await uploadedAsset(fixture, 320, 480)
    const faceBasePreview = fixture.state.items.find((item) => item.id === 'l_face')!.previewAssetId
    let scriptCall = 0
    const script: ChatGenerate = () => {
      scriptCall += 1
      const operation =
        scriptCall === 1
          ? { type: 'replace_layer_pixels', layerId: 'l_face', assetId: uploaded, width: 320, height: 480 }
          : {
              type: 'replace_layer_pixels',
              layerId: 'l_face',
              assetId: faceBasePreview,
              width: 320,
              height: 480
            }
      return chatResult(
        JSON.stringify({
          schemaVersion: 'live2d-layer-script/3',
          operations: [operation],
          previewAssetIds: [],
          summary: '校验阶段应拦下'
        })
      )
    }
    installProvider(
      app,
      routedGenerate({
        analyze: analyzeGenerate(),
        script,
        verify: verifyGenerate()
      })
    )
    try {
      for (const key of ['layer-agent-invalid-provenance', 'layer-agent-wrong-size']) {
        const started = await startViaRoute(fixture, key)
        const settled = await terminalRun(app, started.agentRunId)
        expect(settled.status).toBe('completed')
        expect(app.services.live2dEditRuns.findByAgentRunId(started.agentRunId)).toBeNull()
        const children = await app.services.agent.store.listChildRuns(started.agentRunId)
        expect(children.some((child) => child.definitionId === LIVE2D_LAYERS_VERIFY_ID)).toBe(false)
        const events = await app.services.agent.store.readEvents(started.agentRunId, 0)
        const completedStages = events
          .filter((event) => event.kind === 'pipeline.stage.completed')
          .map((event) => (event.payload as { stageId?: string }).stageId)
        expect(completedStages).toContain('validate')
        expect(completedStages).not.toContain('verify')
      }
    } finally {
      await app.close()
    }
  })
})

describe('live2d layer occlusion pipeline', () => {
  it('splits along the reference contour with occlusion notes and records boundary basis', async () => {
    const app = await layerTestApp()
    const seed = await seedLive2DM0(app)
    const fixture = await seedLayerDocument(app, seed)
    await seedOcclusionFixture(app, seed, fixture)
    installProvider(
      app,
      routedGenerate({
        analyze: occlusionRouteGenerate(),
        script: occlusionScriptGenerate(fixture),
        verify: verifyGenerate()
      })
    )
    try {
      const started = await startViaRoute(fixture, 'layer-agent-occlusion')
      expect(started.statusCode).toBe(202)
      const settled = await terminalRun(app, started.agentRunId)
      expect(settled.status).toBe('completed')
      const candidate = await waitFor(() => app.services.live2dEditRuns.findByAgentRunId(started.agentRunId))
      expect(candidate.status).toBe('preview_ready')
      const candidateState = live2dLayerDocumentStateSchema.parse(candidate.candidateState)
      expect(candidateState.items.find((item) => item.id === 'l_face_split_b')).toMatchObject({
        role: 'other',
        locked: false
      })
      const children = await app.services.agent.store.listChildRuns(started.agentRunId)
      const scriptRun = children.find((child) => child.definitionId === LIVE2D_LAYERS_SCRIPT_ID)!
      const requestedTools = (await app.services.agent.store.readEvents(scriptRun.id, 0))
        .filter((event) => event.kind === 'tool.call.requested')
        .map((event) => (event.payload as { call?: { name?: string } }).call?.name ?? '')
      expect(requestedTools).toEqual(
        expect.arrayContaining(['layer.reference', 'layer.split_by_occlusion', 'layer.preview'])
      )
      expect(children.filter((child) => child.definitionId === LIVE2D_LAYERS_VERIFY_ID)).toHaveLength(2)
    } finally {
      await app.close()
    }
  })
})

const FACE_CUT_PATH = {
  targetLayerId: 'l_face',
  points: [
    { x: 160, y: 0 },
    { x: 160, y: 480 }
  ],
  frontPoint: { x: 80, y: 240 }
}

function cutPathScriptGenerate(fixture: Fixture): ChatGenerate {
  let seq = 0
  return (request) => {
    const messages = toolMessages(request)
    if (messages.length === 0) {
      seq += 1
      return chatResult('', [
        toolCall(`cut-script-${String(seq)}`, 'layer.split_by_path', {
          documentId: fixture.documentId,
          layerId: 'l_face'
        })
      ])
    }
    const split = messages[0]?.value
    const splitOutput =
      split?.ok === true && split.output !== null && typeof split.output === 'object'
        ? (split.output as Record<string, unknown>)
        : null
    if (splitOutput === null) return chatResult('路径拆分失败，返回空操作')
    const fragments = Array.isArray(splitOutput.fragments)
      ? (splitOutput.fragments as Array<Record<string, unknown>>)
      : []
    const [front, back] = fragments
    if (!front || !back) return chatResult('路径拆分结果无效，返回空操作')
    const face = fixture.state.items.find((item) => item.id === 'l_face')!
    const operations: LayerOperation[] = [
      {
        type: 'replace_layer_pixels',
        layerId: 'l_face',
        assetId: String(front.pixelAssetId),
        previewAssetId: String(front.previewAssetId),
        width: face.bbox[2] - face.bbox[0],
        height: face.bbox[3] - face.bbox[1]
      },
      {
        type: 'add_layer',
        layer: {
          id: 'l_face_split_b',
          name: 'l_face split b',
          role: 'other',
          bbox: face.bbox,
          visible: face.visible,
          opacity: face.opacity,
          blendMode: face.blendMode,
          previewAssetId: String(back.previewAssetId),
          pixelAssetId: String(back.pixelAssetId),
          locked: false
        }
      },
      { type: 'reorder_layer', layerId: 'l_face_split_b', toIndex: 1 }
    ]
    if (messages.length === 1) {
      seq += 1
      return chatResult('', [
        toolCall(`cut-script-${String(seq)}`, 'layer.preview', {
          documentId: fixture.documentId,
          operations
        })
      ])
    }
    const preview = messages[1]?.value
    const previewOutput =
      preview?.ok === true && preview.output !== null && typeof preview.output === 'object'
        ? (preview.output as Record<string, unknown>)
        : null
    return chatResult(
      JSON.stringify({
        schemaVersion: 'live2d-layer-script/3',
        operations,
        previewAssetIds:
          previewOutput === null
            ? []
            : [String(previewOutput.beforeAssetId), String(previewOutput.afterAssetId)],
        summary: '按用户切分线拆分完成'
      })
    )
  }
}

describe('live2d layer cut path input', () => {
  it('freezes a valid cut path into the run context and rejects invalid requests', async () => {
    const app = await layerTestApp()
    const seed = await seedLive2DM0(app)
    const fixture = await seedLayerDocument(app, seed)
    installProvider(app, blockingGenerate())
    try {
      const response = await app.app.inject({
        method: 'POST',
        url: `/api/v1/live2d-documents/${fixture.documentId}/layer-agent-runs`,
        headers: { ...app.auth, 'idempotency-key': 'layer-agent-cut-path-valid' },
        payload: {
          intent: '按切分线拆分',
          selectionMaskAssetId: null,
          selectionLayerId: null,
          cutPath: FACE_CUT_PATH,
          targetLayerIds: fixture.targetLayerIds,
          expectedDocumentRowVersion: fixture.rowVersion
        }
      })
      expect(response.statusCode).toBe(202)
      const started = response.json<{ agentRunId: string }>()
      const run = await app.services.agent.harness.getRun(started.agentRunId)
      expect(run?.context).toMatchObject({ cutPath: FACE_CUT_PATH })
      await app.services.agent.harness.interrupt(started.agentRunId)
      const settled = await terminalRun(app, started.agentRunId)
      expect(settled.status).toBe('cancelled')

      const invalidPaths = [
        {
          ...FACE_CUT_PATH,
          points: [
            { x: -1, y: 0 },
            { x: 160, y: 480 }
          ]
        },
        { ...FACE_CUT_PATH, targetLayerId: 'l_body' },
        { ...FACE_CUT_PATH, targetLayerId: fixture.lockedLayerId },
        { ...FACE_CUT_PATH, frontPoint: { x: 400, y: 240 } },
        {
          ...FACE_CUT_PATH,
          points: [
            { x: 100, y: 100 },
            { x: 200, y: 200 },
            { x: 200, y: 100 },
            { x: 100, y: 200 }
          ],
          frontPoint: { x: 150, y: 300 }
        }
      ]
      for (const [index, cutPath] of invalidPaths.entries()) {
        const bad = await app.app.inject({
          method: 'POST',
          url: `/api/v1/live2d-documents/${fixture.documentId}/layer-agent-runs`,
          headers: { ...app.auth, 'idempotency-key': `layer-agent-cut-path-bad-${String(index)}` },
          payload: {
            intent: '按切分线拆分',
            selectionMaskAssetId: null,
            selectionLayerId: null,
            cutPath,
            targetLayerIds: fixture.targetLayerIds,
            expectedDocumentRowVersion: fixture.rowVersion
          }
        })
        expect(bad.statusCode).toBe(400)
        expect(bad.json()).toMatchObject({ error: { code: 'REQUEST_INVALID' } })
      }
    } finally {
      await app.close()
    }
  })
})

describe('live2d layer cut path pipeline', () => {
  it('splits via the frozen cut path and records a candidate with front on top', async () => {
    const app = await layerTestApp()
    const seed = await seedLive2DM0(app)
    const fixture = await seedLayerDocument(app, seed)
    installProvider(
      app,
      routedGenerate({
        analyze: analyzeGenerate(),
        script: cutPathScriptGenerate(fixture),
        verify: verifyGenerate()
      })
    )
    try {
      const response = await app.app.inject({
        method: 'POST',
        url: `/api/v1/live2d-documents/${fixture.documentId}/layer-agent-runs`,
        headers: { ...app.auth, 'idempotency-key': 'layer-agent-cut-path-flow' },
        payload: {
          intent: '按切分线拆分',
          selectionMaskAssetId: null,
          selectionLayerId: null,
          cutPath: FACE_CUT_PATH,
          targetLayerIds: ['l_face'],
          expectedDocumentRowVersion: fixture.rowVersion
        }
      })
      expect(response.statusCode).toBe(202)
      const started = response.json<{ agentRunId: string }>()
      const settled = await terminalRun(app, started.agentRunId)
      expect(settled.status).toBe('completed')
      const candidate = await waitFor(() => app.services.live2dEditRuns.findByAgentRunId(started.agentRunId))
      expect(candidate.status).toBe('preview_ready')
      expect(candidate.context).toMatchObject({
        cutPathTargetLayerId: 'l_face',
        cutPathHash: cutPathHashOf(FACE_CUT_PATH)
      })
      const candidateState = live2dLayerDocumentStateSchema.parse(candidate.candidateState)
      const ids = candidateState.items.map((item) => item.id)
      const frontIndex = ids.indexOf('l_face')
      const backIndex = ids.indexOf('l_face_split_b')
      expect(frontIndex).toBe(backIndex + 1)
      expect(candidateState.items[backIndex]).toMatchObject({ role: 'other' })
      const children = await app.services.agent.store.listChildRuns(started.agentRunId)
      const scriptRun = children.find((child) => child.definitionId === LIVE2D_LAYERS_SCRIPT_ID)!
      const requestedTools = (await app.services.agent.store.readEvents(scriptRun.id, 0))
        .filter((event) => event.kind === 'tool.call.requested')
        .map((event) => (event.payload as { call?: { name?: string } }).call?.name ?? '')
      expect(requestedTools).toContain('layer.split_by_path')
      expect(requestedTools).not.toContain('layer.split_by_color')
      expect(requestedTools).not.toContain('layer.split_by_occlusion')
    } finally {
      await app.close()
    }
  })
})

describe('live2d layer cut path pipeline rejection', () => {
  it('blocks a proposal that ignores the frozen cut path', async () => {
    const app = await layerTestApp()
    const seed = await seedLive2DM0(app)
    const fixture = await seedLayerDocument(app, seed)
    installProvider(
      app,
      routedGenerate({
        analyze: analyzeGenerate(),
        script: () =>
          chatResult(
            JSON.stringify({
              schemaVersion: 'live2d-layer-script/3',
              operations: [{ type: 'rename_layer', layerId: 'l_face', name: 'ignored path' }],
              previewAssetIds: [],
              summary: '忽略了用户切分线'
            })
          ),
        verify: verifyGenerate()
      })
    )
    try {
      const response = await app.app.inject({
        method: 'POST',
        url: `/api/v1/live2d-documents/${fixture.documentId}/layer-agent-runs`,
        headers: { ...app.auth, 'idempotency-key': 'layer-agent-cut-path-ignored' },
        payload: {
          intent: '按切分线拆分',
          selectionMaskAssetId: null,
          selectionLayerId: null,
          cutPath: FACE_CUT_PATH,
          targetLayerIds: ['l_face'],
          expectedDocumentRowVersion: fixture.rowVersion
        }
      })
      expect(response.statusCode).toBe(202)
      const started = response.json<{ agentRunId: string }>()
      const settled = await terminalRun(app, started.agentRunId)
      expect(settled.status).toBe('completed')
      expect(settled.output).toMatchObject({
        kind: 'proposal',
        payload: {
          operations: [],
          evidence: { summary: expect.stringContaining('确定性校验未通过') }
        }
      })
      const children = await app.services.agent.store.listChildRuns(started.agentRunId)
      expect(children.some((child) => child.definitionId === LIVE2D_LAYERS_VERIFY_ID)).toBe(false)
      expect(app.services.live2dEditRuns.findByAgentRunId(started.agentRunId)).toBeNull()
    } finally {
      await app.close()
    }
  })
})
