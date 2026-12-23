import { afterEach, describe, expect, it } from 'vitest'
import {
  LIVE2D_BOARD_GENERATION_SCHEMA,
  LIVE2D_BOARD_PROMPT_SCHEMA,
  hashCanonical,
  newId,
  type Live2DEditRunDto
} from '@agent2live/contracts'
import type { AgentHarness, CreateRunInput } from '@agent2live/agent-runtime'
import { ProviderError, type ImageRequest } from '@agent2live/providers'
import {
  LIVE2D_BOARD_GENERATE_AGENT_ID,
  LIVE2D_BOARD_PROMPT_AGENT_ID
} from '../../../src/domains/live2d/preparation/agent-definitions'
import type { RequestIds } from '../../../src/platform/services/request-ids'
import {
  BoardGenerationService,
  boardSourceAssetId,
  boardGenerationPrompt,
  boardGenerationSourceRef,
  defaultBoardReferencePrompts,
  createBoardGenerateCallback
} from '../../../src/domains/live2d/preparation/board-generation'
import {
  BoardPromptService,
  live2dBoardPromptHash
} from '../../../src/domains/live2d/preparation/board-prompt'
import { createTestApp, type TestApp } from '../../helpers/app'
import { png } from '../../helpers/files'
import { sha256Hex } from '@agent2live/contracts'
import { seedLive2DM0, type Live2DM0Seed } from '../../helpers/seed-live2d-m0'

const IDS: RequestIds = { requestId: 'board-preparation-test', traceId: 'board-preparation-test' }

const MULTI_BOARD_MAIN_SECTION = '银发少女正面主视图，透明背景。'

const MULTI_BOARD_REFERENCE_SECTIONS = [
  ['【表情参考：闭眼】', '银发少女闭眼表情参考，头部特写，保持发型与服装一致，淡灰背景。'],
  ['【表情参考：微笑】', '银发少女微笑表情参考，头部特写，保持发型与服装一致，淡灰背景。'],
  ['【配色参考】', '银发少女配色参考板，仅展示头发、皮肤、眼睛与服装色块。'],
  ['【视角参考】', '银发少女四分之三侧面视角参考，展示发型与服装结构。'],
  ['【局部细节参考】', '银发少女面部与手部配饰局部特写，放大发丝与衣袖纹样。'],
  ['【遮挡参考】', '银发少女后发与衣摆遮挡关系分层示意，展示前后层关系。']
] as const

const MULTI_BOARD_PROMPT =
  `【主视图】\n${MULTI_BOARD_MAIN_SECTION}\n\n` +
  '【表情参考：闭眼】\n银发少女闭眼表情参考，头部特写，保持发型与服装一致，淡灰背景。\n\n' +
  '【表情参考：微笑】\n银发少女微笑表情参考，头部特写，保持发型与服装一致，淡灰背景。\n\n' +
  '【配色参考】\n银发少女配色参考板，仅展示头发、皮肤、眼睛与服装色块。\n\n' +
  '【视角参考】\n银发少女四分之三侧面视角参考，展示发型与服装结构。\n\n' +
  '【局部细节参考】\n银发少女面部与手部配饰局部特写，放大发丝与衣袖纹样。\n\n' +
  '【遮挡参考】\n银发少女后发与衣摆遮挡关系分层示意，展示前后层关系。'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

interface FakeAgent extends Pick<AgentHarness, 'createRun' | 'getRun' | 'createSession'> {
  calls: CreateRunInput[]
}

function insertCompletedRun(ctx: TestApp, request: CreateRunInput, output: unknown, runId: string): void {
  const sessionId = request.sessionId ?? newId('agentSession')
  const now = ctx.clock.now()
  const document = ctx.services.live2dDocuments.get(request.scope.id)
  ctx.db.prepare('insert or ignore into agent_sessions (id, created_at) values (?, ?)').run(sessionId, now)
  ctx.db
    .prepare(
      `insert into agent_runs
       (id, session_id, parent_run_id, definition_id, definition_version, scope_kind, scope_id,
        status, input_hash, context_json, provider_connection_id, provider_model_id, idempotency_key,
        output_json, error_code, created_at, finished_at)
       values (?, ?, null, ?, ?, ?, ?, 'completed', ?, ?, ?, ?, ?, ?, null, ?, ?)`
    )
    .run(
      runId,
      sessionId,
      request.definitionId,
      request.definitionVersion,
      request.scope.kind,
      request.scope.id,
      hashCanonical({ runId, request }),
      JSON.stringify({
        input: request.context,
        baseHashes: { live2dDocument: document.contentHash },
        snapshotRef: null
      }),
      request.provider?.connectionId ?? null,
      request.provider?.modelId ?? null,
      request.idempotencyKey,
      JSON.stringify(output),
      now,
      now
    )
}

function fakeAgent(
  ctx: TestApp,
  outputFor: (request: CreateRunInput, runId: string) => unknown | Promise<unknown>
): FakeAgent {
  const calls: CreateRunInput[] = []
  return {
    calls,
    async createRun(request) {
      calls.push(request)
      const runId = newId('agentRun')
      insertCompletedRun(ctx, request, await outputFor(request, runId), runId)
      const run = await ctx.services.agent.harness.getRun(runId)
      if (run === null) throw new Error('inserted run missing')
      return run
    },
    getRun: (runId) => ctx.services.agent.harness.getRun(runId),
    createSession: (input, creationKey) => ctx.services.agent.harness.createSession(input, creationKey)
  }
}

async function fixture(): Promise<{ ctx: TestApp; seed: Live2DM0Seed }> {
  const ctx = await createTestApp({ facialFeatures: { board: true } })
  cleanups.push(() => ctx.close())
  const seed = await seedLive2DM0(ctx)
  return { ctx, seed }
}

function promptService(ctx: TestApp, agent: Pick<AgentHarness, 'createRun' | 'getRun' | 'createSession'>) {
  return new BoardPromptService({
    db: ctx.db,
    clock: ctx.clock,
    projects: ctx.services.live2dProjects,
    documents: ctx.services.live2dDocuments,
    editRuns: ctx.services.live2dEditRuns,
    connections: ctx.services.providerConnections,
    assets: ctx.services.assets,
    agent
  })
}

function generationService(ctx: TestApp, agent: Pick<AgentHarness, 'createRun' | 'getRun'>) {
  return new BoardGenerationService({
    db: ctx.db,
    clock: ctx.clock,
    projects: ctx.services.live2dProjects,
    documents: ctx.services.live2dDocuments,
    editRuns: ctx.services.live2dEditRuns,
    connections: ctx.services.providerConnections,
    agent
  })
}

function chatConnection(ctx: TestApp, supportsVision = true): { connectionId: string; modelId: string } {
  const connection = ctx.services.providerConnections.create(
    {
      label: supportsVision ? 'Vision chat' : 'Text chat',
      kind: 'chat',
      adapter: 'mock',
      enabled: true,
      capabilities: {
        schemaVersion: 'provider-capabilities/1',
        chat: { maxImages: supportsVision ? 4 : 0, maxPromptChars: 20_000, supportsVision }
      }
    },
    IDS
  )
  return { connectionId: connection.id, modelId: 'mock-chat' }
}

function imageConnection(ctx: TestApp): { connectionId: string; modelId: string } {
  const connection = ctx.services.providerConnections.create(
    {
      label: 'Mock image',
      kind: 'image',
      adapter: 'mock',
      enabled: true,
      capabilities: {
        schemaVersion: 'provider-capabilities/1',
        image: {
          maxReferenceImages: 4,
          maxPromptChars: 20_000,
          supportsNegativePrompt: false,
          supportsWeightSyntax: false,
          supportsSeed: true,
          maxCount: 4,
          sizes: ['1584x2816', '1024x1792']
        }
      }
    },
    IDS
  )
  return { connectionId: connection.id, modelId: 'mock-image' }
}

async function waitForEditRun(
  ctx: TestApp,
  documentId: string,
  proposalSchema: string
): Promise<Live2DEditRunDto> {
  const end = Date.now() + 5_000
  for (;;) {
    const found = ctx.services.live2dEditRuns
      .listForDocument(documentId)
      .find((run) => run.proposalSchema === proposalSchema)
    if (found) return found
    if (Date.now() > end) throw new Error('edit run was not recorded')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

describe('Live2D board prompt service', () => {
  it('turns a source artwork into one full prompt proposal without a prompt version', async () => {
    const { ctx, seed } = await fixture()
    const model = chatConnection(ctx)
    const prompt = '单角色正面全身主视图，透明背景，双手完整可见。'
    const agent = fakeAgent(ctx, (request) => {
      expect(request.definitionId).toBe(LIVE2D_BOARD_PROMPT_AGENT_ID)
      return {
        kind: 'proposal',
        proposalSchema: LIVE2D_BOARD_PROMPT_SCHEMA,
        proposalHash: hashCanonical({
          schemaVersion: LIVE2D_BOARD_PROMPT_SCHEMA,
          prompt
        }),
        payload: { schemaVersion: LIVE2D_BOARD_PROMPT_SCHEMA, prompt }
      }
    })
    const service = promptService(ctx, agent)

    const started = await service.createProposal(
      seed.live2dProjectVersionId,
      { feedback: '', model },
      'prompt-proposal-1',
      IDS
    )
    expect(started.agentRunId).not.toHaveLength(0)
    expect(agent.calls[0]?.context).toMatchObject({
      subjectAssetId: seed.primaryArtworkAssetId,
      feedback: null
    })

    const proposal = await waitForEditRun(ctx, seed.documentIds.preparation, LIVE2D_BOARD_PROMPT_SCHEMA)
    expect(proposal.candidateState).toMatchObject({
      boardPrompt: prompt,
      boardPromptHash: live2dBoardPromptHash(prompt)
    })
    const current = ctx.services.live2dDocuments.get(seed.documentIds.preparation)
    const accepted = ctx.services.live2dEditRuns.accept(current.id, proposal.id, current.rowVersion, IDS)
    expect(accepted.state).toMatchObject({
      boardPrompt: prompt,
      boardPromptHash: live2dBoardPromptHash(prompt)
    })
    expect(
      ctx.db
        .prepare(
          "select count(*) as n from sqlite_master where type = 'table' and name = 'live2d_preparation_prompt_versions'"
        )
        .get()
    ).toEqual({ n: 0 })
  })

  it('rejects an explicit non-vision model before creating a run', async () => {
    const { ctx, seed } = await fixture()
    const model = chatConnection(ctx, false)
    const agent = fakeAgent(ctx, () => {
      throw new Error('unexpected run')
    })
    const service = promptService(ctx, agent)

    await expect(
      service.createProposal(
        seed.live2dProjectVersionId,
        { feedback: '调整表情', model },
        'prompt-proposal-non-vision',
        IDS
      )
    ).rejects.toMatchObject({
      code: 'PROVIDER_CAPABILITY_UNSUPPORTED',
      details: { capability: 'chat.vision' }
    })
    expect(agent.calls).toHaveLength(0)
  })

  it('replaces the full prompt manually without creating an edit run', async () => {
    const { ctx, seed } = await fixture()
    const service = promptService(ctx, {
      async createRun() {
        throw new Error('unexpected run')
      },
      async createSession() {
        throw new Error('unexpected session')
      },
      async getRun() {
        return null
      }
    })
    const document = ctx.services.live2dDocuments.get(seed.documentIds.preparation)

    const replaced = service.replaceManually(
      document.id,
      '手工替换后的完整角色板提示词。',
      document.rowVersion,
      IDS
    )

    expect(replaced.state).toMatchObject({
      boardPrompt: '手工替换后的完整角色板提示词。',
      boardPromptHash: live2dBoardPromptHash('手工替换后的完整角色板提示词。')
    })
    expect(ctx.services.live2dEditRuns.listForDocument(document.id)).toHaveLength(0)
    expect(ctx.services.live2dDocuments.listOperations(document.id)).toHaveLength(1)
  })
})

describe('Live2D board generation service', () => {
  it('uses an uploaded source before falling back to the version artwork', () => {
    expect(
      boardSourceAssetId({ source: { kind: 'uploaded_asset', assetId: 'asset_uploaded' } }, 'asset_version')
    ).toBe('asset_uploaded')
    expect(boardSourceAssetId({}, 'asset_version')).toBe('asset_version')
  })

  it('includes target background, hands, feet and expression semantics in the generation prompt', () => {
    const prompt = boardGenerationPrompt('银发少女正面主视图。', {
      target: {
        schemaVersion: 'live2d-target-requirements/1',
        bodyRange: 'full_body',
        requireHands: true,
        requireFeet: true,
        expressions: ['浅笑', '闭眼'],
        mouthShapes: 'basic',
        motionRange: 'medium',
        background: 'solid',
        notes: '保留发夹'
      }
    })
    expect(prompt).toContain('全身')
    expect(prompt).toContain('双手完整可见')
    expect(prompt).toContain('双脚完整可见')
    expect(prompt).toContain('浅笑、闭眼')
    expect(prompt).toContain('基础口型')
    expect(prompt).toContain('纯色背景')
    expect(prompt).toContain('保留发夹')
    expect(prompt).toContain('分别作为独立表情参考图生成')
    expect(prompt).not.toContain('不要拆成多张参考图')
    const missing = boardGenerationPrompt('银发少女正面主视图。', {})
    expect(missing).toContain('不补造缺失肢体')
  })

  it('builds default reference prompts for expressions, palette, view, detail and occlusion', () => {
    const withExpressions = defaultBoardReferencePrompts({
      target: {
        schemaVersion: 'live2d-target-requirements/1',
        bodyRange: 'full_body',
        requireHands: true,
        requireFeet: true,
        expressions: ['闭眼', '微笑', '闭眼'],
        mouthShapes: 'basic',
        motionRange: 'medium',
        background: 'transparent'
      }
    })
    expect(withExpressions.map((reference) => reference.role)).toEqual([
      'expression',
      'expression',
      'expression',
      'palette',
      'view',
      'detail',
      'occlusion'
    ])
    expect(withExpressions.slice(0, 3).map((reference) => reference.label)).toEqual([
      '表情参考 · 闭眼',
      '表情参考 · 张嘴',
      '表情参考 · 微笑'
    ])
    expect(withExpressions.slice(0, 3).map((reference) => reference.expressionKey)).toEqual([
      'eyes.closed',
      'mouth.open',
      'mouth.smile'
    ])
    expect(withExpressions[0]?.prompt).toContain('双眼自然完全闭合')
    expect(withExpressions[0]?.prompt).not.toContain('银发少女正面主视图')
    expect(withExpressions[3]?.prompt).toContain('配色参考板')
    expect(withExpressions[4]?.prompt).toContain('侧面视角')
    expect(withExpressions[5]?.prompt).toContain('局部细节')
    expect(withExpressions[6]?.prompt).toContain('遮挡')

    const defaults = defaultBoardReferencePrompts({})
    expect(defaults.map((reference) => reference.role)).toEqual([
      'expression',
      'expression',
      'palette',
      'view',
      'detail',
      'occlusion'
    ])
    expect(defaults[0]).toMatchObject({ label: '表情参考 · 闭眼', expressionKey: 'eyes.closed' })
    expect(defaults[1]).toMatchObject({ label: '表情参考 · 张嘴', expressionKey: 'mouth.open' })
  })

  it('generates the main board image and each reference image with the selected provider', async () => {
    const { ctx, seed } = await fixture()
    const model = imageConnection(ctx)
    const mainSection = MULTI_BOARD_MAIN_SECTION
    const referenceSections = MULTI_BOARD_REFERENCE_SECTIONS
    const prompt = MULTI_BOARD_PROMPT
    const promptHash = live2dBoardPromptHash(prompt)
    const document = ctx.services.live2dDocuments.patch(
      seed.documentIds.preparation,
      {
        state: {
          ...ctx.services.live2dDocuments.get(seed.documentIds.preparation).state,
          boardPrompt: prompt,
          boardPromptHash: promptHash,
          target: {
            schemaVersion: 'live2d-target-requirements/1',
            bodyRange: 'full_body',
            requireHands: true,
            requireFeet: false,
            expressions: ['闭眼', '微笑'],
            mouthShapes: 'basic',
            motionRange: 'medium',
            background: 'transparent'
          }
        }
      },
      1,
      IDS
    )
    const requests: Array<{
      prompt: string
      count?: number | undefined
      size: string
      references: Buffer[]
    }> = []
    const ingested: string[] = []
    let sequence = 0
    const callback = createBoardGenerateCallback({
      documents: {
        listVersionDocuments: () => [document]
      } as unknown as Parameters<typeof createBoardGenerateCallback>[0]['documents'],
      assets: {
        openContent: () => ({
          asset: { id: seed.primaryArtworkAssetId, mediaType: 'image/png' },
          bytes: Buffer.from('source')
        }),
        ingestGenerated: async (input: {
          bytes: Buffer
          mimeType: string
          sourceRef: string
          modelRef: string
        }) => {
          sequence += 1
          const assetId = `ast_generated_${String(sequence)}`
          ingested.push(assetId)
          return {
            asset: { id: assetId, mediaType: input.mimeType, width: 1024, height: 1792 }
          }
        }
      } as unknown as Parameters<typeof createBoardGenerateCallback>[0]['assets'],
      connections: ctx.services.providerConnections,
      registry: {
        image: async () => ({
          generate: async (request: ImageRequest) => {
            requests.push({
              prompt: request.prompt,
              count: request.count,
              size: request.size ?? '',
              references: (request.referenceImages ?? []).map((reference) => reference.data)
            })
            const bytes = Buffer.from(`image-${String(requests.length)}`)
            return {
              model: 'mock-image/1',
              providerRequestId: null,
              images: [
                {
                  data: bytes,
                  mimeType: 'image/png',
                  sha256: sha256Hex(bytes),
                  width: 1024,
                  height: 1792
                }
              ]
            }
          }
        })
      } as unknown as Parameters<typeof createBoardGenerateCallback>[0]['registry'],
      sourceArtworkAssetId: () => seed.primaryArtworkAssetId
    })

    const result = await callback(
      {
        projectVersionId: seed.live2dProjectVersionId,
        boardPromptHash: promptHash,
        generationSeq: 1,
        providerConnectionId: model.connectionId,
        modelId: model.modelId,
        imageSize: '1024x1792'
      },
      { runId: 'arun_board_multi', signal: new AbortController().signal }
    )

    const mainBytes = Buffer.from('image-1')
    const sourceBytes = Buffer.from('source')
    expect(requests).toHaveLength(8)
    expect(requests.every((request) => request.count === 1 && request.size === '1024x1792')).toBe(true)
    expect(new Set(requests.map((request) => request.prompt)).size).toBe(8)
    expect(requests[0]?.prompt).toContain(mainSection)
    expect(requests[0]?.prompt).toContain('角色完整不出画')
    expect(requests[0]?.prompt).not.toContain('配色参考')
    expect(requests[0]?.references[0]?.equals(sourceBytes)).toBe(true)
    expect(requests[1]?.prompt).toContain('双眼自然完全闭合')
    expect(requests[1]?.prompt).toContain(referenceSections[0]![1])
    expect(requests[2]?.prompt).toContain('嘴巴自然张开')
    expect(requests[3]?.prompt).toContain('嘴角自然上扬微笑')
    expect(requests[3]?.prompt).toContain(referenceSections[1]![1])
    for (const index of [1, 2, 3]) {
      expect(requests[index]?.references[0]?.equals(mainBytes)).toBe(true)
      expect(requests[index]?.prompt).not.toContain(mainSection)
    }
    for (const [index, section] of referenceSections.slice(2).entries()) {
      const requestPrompt = requests[index + 4]?.prompt ?? ''
      expect(requestPrompt).toContain(section[1])
      expect(requestPrompt).not.toContain(mainSection)
      expect(requests[index + 4]?.references[0]?.equals(sourceBytes)).toBe(true)
    }
    expect(result.assetId).toBe('ast_generated_1')
    expect(result.providerVersion).toBe('mock-image/1')
    expect(result.mainContentHash).toBe(sha256Hex(mainBytes))
    expect(result.boardReferenceAssets?.map((reference) => reference.role)).toEqual([
      'expression',
      'expression',
      'expression',
      'palette',
      'view',
      'detail',
      'occlusion'
    ])
    expect(result.boardReferenceAssets?.map((reference) => reference.assetId)).toEqual(ingested.slice(1))
    expect(result.boardReferenceAssets?.slice(0, 3)).toMatchObject([
      { label: '表情参考 · 闭眼', expressionKey: 'eyes.closed' },
      { label: '表情参考 · 张嘴', expressionKey: 'mouth.open' },
      { label: '表情参考 · 微笑', expressionKey: 'mouth.smile' }
    ])
  })

  it('keeps a generated board as a candidate until the user accepts it', async () => {
    const { ctx, seed } = await fixture()
    const prompt = '单角色正面全身主视图，透明背景。'
    const promptHash = live2dBoardPromptHash(prompt)
    const prepared = ctx.services.live2dDocuments.patch(
      seed.documentIds.preparation,
      {
        state: {
          ...ctx.services.live2dDocuments.get(seed.documentIds.preparation).state,
          boardPrompt: prompt,
          boardPromptHash: promptHash,
          source: {
            kind: 'art_version',
            assetId: seed.primaryArtworkAssetId,
            artVersionId: seed.primaryArtVersionIds[1],
            promptVersionId: seed.primaryPromptVersionId
          }
        }
      },
      1,
      IDS
    )
    const agent = fakeAgent(ctx, async (request, runId) => {
      expect(request.definitionId).toBe(LIVE2D_BOARD_GENERATE_AGENT_ID)
      expect(request.context).toMatchObject({
        boardPromptHash: promptHash,
        generationSeq: 1
      })
      const image = await ctx.services.assets.ingestGenerated({
        bytes: await png(512, 896, { r: 12, g: 90, b: 70 }),
        mimeType: 'image/png',
        sourceRef: boardGenerationSourceRef(runId),
        modelRef: 'mock-image/1'
      })
      const reference = await ctx.services.assets.ingestGenerated({
        bytes: await png(512, 896, { r: 80, g: 90, b: 120 }),
        mimeType: 'image/png',
        sourceRef: boardGenerationSourceRef(runId),
        modelRef: 'mock-image/1'
      })
      const payload = {
        schemaVersion: LIVE2D_BOARD_GENERATION_SCHEMA,
        assetId: image.asset.id,
        width: image.asset.width ?? 512,
        height: image.asset.height ?? 896,
        boardReferenceAssets: [{ assetId: reference.asset.id, role: 'palette', label: '配色参考' }],
        promptHash,
        generationSeq: 1,
        providerVersion: 'mock-image/1'
      }
      return {
        kind: 'proposal',
        proposalSchema: LIVE2D_BOARD_GENERATION_SCHEMA,
        proposalHash: hashCanonical(payload),
        payload
      }
    })
    const service = generationService(ctx, agent)

    await service.generate(prepared.id, { boardPromptHash: promptHash }, 'board-generation-1', IDS)
    const candidate = await waitForEditRun(ctx, prepared.id, LIVE2D_BOARD_GENERATION_SCHEMA)
    expect(ctx.services.live2dDocuments.get(prepared.id).state.boardArtAssetId).toBeUndefined()
    expect(candidate.candidateState).toMatchObject({
      boardPromptHashAtGeneration: promptHash,
      boardGenerationCount: 1,
      boardReferenceAssets: [{ assetId: expect.stringMatching(/^ast_/), role: 'palette', label: '配色参考' }],
      ready: true
    })
    expect(candidate.afterAssetIds).toHaveLength(2)
    expect(candidate.evidence).toMatchObject({ referenceAssetCount: 1 })

    const current = ctx.services.live2dDocuments.get(prepared.id)
    const accepted = ctx.services.live2dEditRuns.accept(current.id, candidate.id, current.rowVersion, IDS)
    expect(accepted.state).toMatchObject({
      boardPromptHashAtGeneration: promptHash,
      boardGenerationCount: 1,
      boardReferenceAssets: [{ assetId: expect.stringMatching(/^ast_/), role: 'palette', label: '配色参考' }],
      ready: true
    })
    expect(accepted.state.boardArtAssetId).toEqual(expect.any(String))
  })

  it('carries the selected image model and size into the board run context', async () => {
    const { ctx, seed } = await fixture()
    const model = imageConnection(ctx)
    const prompt = '单角色正面全身主视图。'
    const promptHash = live2dBoardPromptHash(prompt)
    const document = ctx.services.live2dDocuments.patch(
      seed.documentIds.preparation,
      {
        state: {
          ...ctx.services.live2dDocuments.get(seed.documentIds.preparation).state,
          boardPrompt: prompt,
          boardPromptHash: promptHash
        }
      },
      1,
      IDS
    )
    const agent = fakeAgent(ctx, () => ({ kind: 'message', text: 'ok' }))
    const service = generationService(ctx, agent)

    await service.generate(
      document.id,
      { boardPromptHash: promptHash, model, size: '1584x2816' },
      'board-generation-selection',
      IDS
    )
    expect(agent.calls[0]?.context).toMatchObject({
      boardPromptHash: promptHash,
      imageProviderConnectionId: model.connectionId,
      imageModelId: model.modelId,
      imageSize: '1584x2816'
    })
  })

  it('rejects a size the selected image model does not advertise', async () => {
    const { ctx, seed } = await fixture()
    const model = imageConnection(ctx)
    const prompt = '单角色正面全身主视图。'
    const promptHash = live2dBoardPromptHash(prompt)
    const document = ctx.services.live2dDocuments.patch(
      seed.documentIds.preparation,
      {
        state: {
          ...ctx.services.live2dDocuments.get(seed.documentIds.preparation).state,
          boardPrompt: prompt,
          boardPromptHash: promptHash
        }
      },
      1,
      IDS
    )
    const service = generationService(ctx, {
      async createRun() {
        throw new Error('unexpected run')
      },
      async getRun() {
        return null
      }
    })

    await expect(
      service.generate(
        document.id,
        { boardPromptHash: promptHash, model, size: '512x896' },
        'board-generation-size',
        IDS
      )
    ).rejects.toMatchObject({
      code: 'REQUEST_INVALID',
      details: { reason: expect.stringContaining('image size') }
    })
  })

  it('rejects a generation request after the prompt hash changes', async () => {
    const { ctx, seed } = await fixture()
    const service = generationService(ctx, {
      async createRun() {
        throw new Error('unexpected run')
      },
      async getRun() {
        return null
      }
    })
    const document = ctx.services.live2dDocuments.get(seed.documentIds.preparation)
    const changed = ctx.services.live2dDocuments.patch(
      document.id,
      {
        state: {
          ...document.state,
          boardPrompt: '当前提示词',
          boardPromptHash: live2dBoardPromptHash('当前提示词')
        }
      },
      document.rowVersion,
      IDS
    )

    await expect(
      service.generate(
        changed.id,
        { boardPromptHash: live2dBoardPromptHash('旧提示词') },
        'board-generation-stale',
        IDS
      )
    ).rejects.toMatchObject({
      code: 'REQUEST_INVALID',
      details: { reason: expect.stringContaining('boardPromptHash') }
    })
  })
})

describe('Live2D board expression isolation and retry', () => {
  it('isolates a failed expression and retries only that action against the main image', async () => {
    const { ctx, seed } = await fixture()
    const model = imageConnection(ctx)
    const prompt = '银发少女正面主视图。'
    const promptHash = live2dBoardPromptHash(prompt)
    const document = ctx.services.live2dDocuments.patch(
      seed.documentIds.preparation,
      {
        state: {
          ...ctx.services.live2dDocuments.get(seed.documentIds.preparation).state,
          boardPrompt: prompt,
          boardPromptHash: promptHash,
          target: {
            schemaVersion: 'live2d-target-requirements/1',
            bodyRange: 'bust',
            requireHands: false,
            requireFeet: false,
            expressions: [],
            mouthShapes: 'basic',
            motionRange: 'medium',
            background: 'transparent'
          }
        }
      },
      1,
      IDS
    )
    const sourceBytes = Buffer.from('source-image')
    const generatedAssets = new Map<string, Buffer>()
    const requests: Array<{ prompt: string; references: Buffer[] }> = []
    let failClosedEyes = true
    let generated = 0
    const callback = createBoardGenerateCallback({
      documents: {
        listVersionDocuments: () => [document]
      } as unknown as Parameters<typeof createBoardGenerateCallback>[0]['documents'],
      assets: {
        openContent: (assetId: string) => {
          if (assetId === seed.primaryArtworkAssetId) {
            return {
              asset: { id: assetId, mediaType: 'image/png', width: 512, height: 512 },
              bytes: sourceBytes
            }
          }
          const bytes = generatedAssets.get(assetId)
          if (bytes === undefined) throw new Error(`missing asset ${assetId}`)
          return {
            asset: { id: assetId, mediaType: 'image/png', width: 512, height: 512 },
            bytes
          }
        },
        ingestGenerated: async (input: { bytes: Buffer; mimeType: string }) => {
          generated += 1
          const assetId = `ast_retry_${String(generated)}`
          generatedAssets.set(assetId, input.bytes)
          return {
            asset: {
              id: assetId,
              mediaType: input.mimeType,
              width: 512,
              height: 512,
              sha256: sha256Hex(input.bytes)
            }
          }
        }
      } as unknown as Parameters<typeof createBoardGenerateCallback>[0]['assets'],
      connections: ctx.services.providerConnections,
      registry: {
        image: async () => ({
          generate: async (request: ImageRequest) => {
            requests.push({
              prompt: request.prompt,
              references: (request.referenceImages ?? []).map((reference) => reference.data)
            })
            if (failClosedEyes && request.prompt.includes('双眼自然完全闭合')) {
              failClosedEyes = false
              throw new ProviderError('PROVIDER_CONTENT_FILTERED', 'content filtered')
            }
            const bytes = Buffer.from(`retry-image-${String(requests.length)}`)
            return {
              model: 'mock-image/1',
              providerRequestId: null,
              images: [
                {
                  data: bytes,
                  mimeType: 'image/png' as const,
                  sha256: sha256Hex(bytes),
                  width: 512,
                  height: 512
                }
              ]
            }
          }
        })
      } as unknown as Parameters<typeof createBoardGenerateCallback>[0]['registry'],
      sourceArtworkAssetId: () => seed.primaryArtworkAssetId
    })
    const startValue = {
      projectVersionId: seed.live2dProjectVersionId,
      boardPromptHash: promptHash,
      generationSeq: 1,
      providerConnectionId: model.connectionId,
      modelId: model.modelId,
      imageSize: '1024x1792'
    }
    const first = await callback(startValue, {
      runId: 'arun_board_first',
      signal: new AbortController().signal
    })
    const mainBytes = Buffer.from('retry-image-1')
    expect(first.expressionFailures).toEqual([
      { actionKey: 'eyes.closed', label: '闭眼', reason: '内容被提供方拒绝' }
    ])
    expect(first.boardReferenceAssets?.map((reference) => reference.expressionKey ?? reference.role)).toEqual(
      ['mouth.open', 'palette', 'view', 'detail', 'occlusion']
    )
    expect(requests[0]?.references[0]?.equals(sourceBytes)).toBe(true)
    const mouthRequest = requests.find((request) => request.prompt.includes('嘴巴自然张开'))
    expect(mouthRequest?.references[0]?.equals(mainBytes)).toBe(true)

    const requestCountBeforeRetry = requests.length
    const pasted = await callback(
      {
        ...startValue,
        generationSeq: 2,
        retryMainAssetId: first.assetId,
        retryMainHash: first.mainContentHash,
        retryActions: [{ actionKey: 'eyes.closed', label: '闭眼' }]
      },
      { runId: 'arun_board_retry', signal: new AbortController().signal }
    )
    expect(requests.length - requestCountBeforeRetry).toBe(1)
    const retried = requests[requests.length - 1]!
    expect(retried.prompt).toContain('双眼自然完全闭合')
    expect(retried.references[0]?.equals(mainBytes)).toBe(true)
    expect(pasted.assetId).toBe(first.assetId)
    expect(pasted.mainContentHash).toBe(first.mainContentHash)
    expect(pasted.expressionFailures).toBeUndefined()
    expect(pasted.boardReferenceAssets).toHaveLength(1)
    expect(pasted.boardReferenceAssets?.[0]).toMatchObject({
      role: 'expression',
      expressionKey: 'eyes.closed',
      expressionMeta: {
        actionKey: 'eyes.closed',
        mainAssetId: first.assetId,
        mainContentHash: first.mainContentHash,
        quality: { status: 'extractable' }
      }
    })

    await expect(
      callback(
        {
          ...startValue,
          generationSeq: 3,
          retryMainAssetId: first.assetId,
          retryMainHash: 'f'.repeat(64),
          retryActions: [{ actionKey: 'eyes.closed', label: '闭眼' }]
        },
        { runId: 'arun_board_retry_stale', signal: new AbortController().signal }
      )
    ).rejects.toMatchObject({ code: 'REQUEST_INVALID' })
  })

  it('merges retried expression references and rejects a stale main hash at run start', async () => {
    const { ctx, seed } = await fixture()
    const model = imageConnection(ctx)
    const prompt = '银发少女正面主视图。'
    const promptHash = live2dBoardPromptHash(prompt)
    const mainAsset = await ctx.services.assets.ingestGenerated({
      bytes: await png(64, 64, { r: 10, g: 20, b: 30 }),
      mimeType: 'image/png',
      sourceRef: 'test-main',
      modelRef: 'mock-image/1'
    })
    const previousMouth = await ctx.services.assets.ingestGenerated({
      bytes: await png(64, 64, { r: 40, g: 50, b: 60 }),
      mimeType: 'image/png',
      sourceRef: 'test-mouth',
      modelRef: 'mock-image/1'
    })
    const palette = await ctx.services.assets.ingestGenerated({
      bytes: await png(64, 64, { r: 70, g: 80, b: 90 }),
      mimeType: 'image/png',
      sourceRef: 'test-palette',
      modelRef: 'mock-image/1'
    })
    const newClosed = await ctx.services.assets.ingestGenerated({
      bytes: await png(64, 64, { r: 100, g: 110, b: 120 }),
      mimeType: 'image/png',
      sourceRef: 'test-closed',
      modelRef: 'mock-image/1'
    })
    const document = ctx.services.live2dDocuments.patch(
      seed.documentIds.preparation,
      {
        state: {
          ...ctx.services.live2dDocuments.get(seed.documentIds.preparation).state,
          boardPrompt: prompt,
          boardPromptHash: promptHash,
          boardArtAssetId: mainAsset.asset.id,
          boardArtContentHash: mainAsset.asset.sha256,
          boardGenerationCount: 1,
          boardReferenceAssets: [
            {
              assetId: previousMouth.asset.id,
              role: 'expression',
              label: '表情参考 · 张嘴',
              expressionKey: 'mouth.open'
            },
            { assetId: palette.asset.id, role: 'palette', label: '配色参考' }
          ],
          boardExpressionFailures: [{ actionKey: 'eyes.closed', label: '闭眼', reason: '内容被提供方拒绝' }]
        }
      },
      1,
      IDS
    )
    const agent = fakeAgent(ctx, (request) => {
      expect(request.context).toMatchObject({
        retryMainAssetId: mainAsset.asset.id,
        retryMainHash: mainAsset.asset.sha256,
        retryActions: [{ actionKey: 'eyes.closed', label: '闭眼' }]
      })
      const payload = {
        schemaVersion: LIVE2D_BOARD_GENERATION_SCHEMA,
        assetId: mainAsset.asset.id,
        width: 64,
        height: 64,
        boardReferenceAssets: [
          {
            assetId: newClosed.asset.id,
            role: 'expression',
            label: '表情参考 · 闭眼',
            expressionKey: 'eyes.closed',
            expressionMeta: {
              version: 'board-expression-reference/1',
              actionKey: 'eyes.closed',
              mainAssetId: mainAsset.asset.id,
              mainContentHash: mainAsset.asset.sha256,
              canvas: { width: 64, height: 64 },
              crop: null,
              transform: { scale: 1, offsetX: 0, offsetY: 0, rotationDeg: 0 },
              maskAssetId: null,
              partAssetIds: [],
              quality: { status: 'extractable', reason: null }
            }
          }
        ],
        mainContentHash: mainAsset.asset.sha256,
        promptHash,
        generationSeq: 2,
        providerVersion: 'board-retry'
      }
      return {
        kind: 'proposal',
        proposalSchema: LIVE2D_BOARD_GENERATION_SCHEMA,
        proposalHash: hashCanonical(payload),
        payload
      }
    })
    const service = generationService(ctx, agent)

    await expect(
      service.generate(
        document.id,
        {
          boardPromptHash: promptHash,
          model,
          size: '1024x1792',
          expressionRetry: {
            mainHash: 'f'.repeat(64),
            actions: [{ actionKey: 'eyes.closed', label: '闭眼' }]
          }
        },
        'board-retry-stale',
        IDS
      )
    ).rejects.toMatchObject({ code: 'REQUEST_INVALID' })

    await service.generate(
      document.id,
      {
        boardPromptHash: promptHash,
        model,
        size: '1024x1792',
        expressionRetry: {
          mainHash: mainAsset.asset.sha256,
          actions: [{ actionKey: 'eyes.closed', label: '闭眼' }]
        }
      },
      'board-retry-1',
      IDS
    )
    const candidate = await waitForEditRun(ctx, document.id, LIVE2D_BOARD_GENERATION_SCHEMA)
    expect(candidate.candidateState).toMatchObject({
      boardArtAssetId: mainAsset.asset.id,
      boardArtContentHash: mainAsset.asset.sha256,
      boardGenerationCount: 2,
      boardReferenceAssets: [
        expect.objectContaining({ assetId: previousMouth.asset.id, expressionKey: 'mouth.open' }),
        expect.objectContaining({ assetId: palette.asset.id, role: 'palette' }),
        expect.objectContaining({
          assetId: newClosed.asset.id,
          expressionKey: 'eyes.closed',
          expressionMeta: expect.objectContaining({ mainContentHash: mainAsset.asset.sha256 })
        })
      ]
    })
    expect(candidate.candidateState?.['boardExpressionFailures']).toBeUndefined()
    expect(candidate.evidence).toMatchObject({ retryActionKeys: ['eyes.closed'] })
  })
})
