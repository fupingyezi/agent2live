import { describe, expect, it, vi } from 'vitest'
import {
  hashCanonical,
  newId,
  sha256Hex,
  type Live2DAuditDto,
  type Live2DEditRunDto,
  type TargetRequirements
} from '@agent2live/contracts'
import type { AgentHarness, CreateRunInput } from '@agent2live/agent-runtime'
import type { ImageProvider, ImageRequest } from '@agent2live/providers'
import {
  LIVE2D_PREPARATION_DEFINITION_VERSION,
  LIVE2D_PREPARATION_PLAN_PROPOSAL_SCHEMA,
  LIVE2D_PREPARATION_READY_ART_ID,
  LIVE2D_PREPARATION_READY_ART_PROPOSAL_SCHEMA,
  preparationPlanOutputSchema
} from '../../../src/domains/live2d/preparation/agent-definitions'
import type { AppError } from '../../../src/platform/errors'
import { MAX_IMAGE_BYTES } from '../../../src/platform/images/validate'
import type { ProviderConnectionService } from '../../../src/domains/provider'
import type { ProviderRegistry } from '../../../src/domains/provider'
import type { RequestIds } from '../../../src/platform/services/request-ids'
import {
  buildPreparationSpec,
  preparationPlanHash,
  PreparationPlannerService,
  readPreparationPlan,
  type PreparationSpec
} from '../../../src/domains/live2d/preparation/planner'
import { ReadyArtService } from '../../../src/domains/live2d/preparation/ready-art'
import {
  createReadyArtGenerateCallback,
  readyArtSourceRef
} from '../../../src/domains/live2d/preparation/ready-art-provider'
import { createTestApp, type TestApp } from '../../helpers/app'
import { png } from '../../helpers/files'
import { transparentSingle } from '../../helpers/live2d-preparation-fixtures'
import { multipartPayload } from '../../helpers/seed-prompt'
import { seedLive2DM0, type Live2DM0Seed } from '../../helpers/seed-live2d-m0'

const IDS: RequestIds = { requestId: 'live2d-ready-art-test', traceId: 'live2d-ready-art-test' }

const TARGET: TargetRequirements = {
  schemaVersion: 'live2d-target-requirements/1',
  bodyRange: 'full_body',
  requireHands: true,
  requireFeet: false,
  expressions: ['closed_eyes', 'open_mouth'],
  mouthShapes: 'basic',
  motionRange: 'medium',
  background: 'transparent'
}

interface ProblemJson {
  error: { code: string; details: Record<string, unknown> }
}

interface FakeAgent extends Pick<AgentHarness, 'createRun' | 'getRun'> {
  calls: CreateRunInput[]
}

type OutputFactory = (request: CreateRunInput, runId: string) => unknown | Promise<unknown>

function thrownError(run: () => unknown): AppError {
  try {
    run()
  } catch (error) {
    return error as AppError
  }
  throw new Error('expected the call to throw')
}

async function rejectionOf(run: () => Promise<unknown>): Promise<AppError> {
  try {
    await run()
  } catch (error) {
    return error as AppError
  }
  throw new Error('expected the call to reject')
}

async function fixture(): Promise<{ ctx: TestApp; seed: Live2DM0Seed }> {
  const ctx = await createTestApp()
  const seed = await seedLive2DM0(ctx)
  return { ctx, seed }
}

function preparationDocument(ctx: TestApp, seed: Live2DM0Seed) {
  return ctx.services.live2dDocuments.get(seed.documentIds.preparation)
}

function proposalOutput(proposalSchema: string, payload: unknown): Record<string, unknown> {
  return { kind: 'proposal', proposalSchema, proposalHash: hashCanonical(payload), payload }
}

function insertCompletedRun(
  ctx: TestApp,
  request: CreateRunInput,
  output: unknown,
  runId = newId('agentRun')
): string {
  const sessionId = newId('agentSession')
  const now = ctx.clock.now()
  const document = ctx.services.live2dDocuments.get(request.scope.id)
  ctx.db.prepare('insert into agent_sessions (id, created_at) values (?, ?)').run(sessionId, now)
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
      hashCanonical({ runId, definitionId: request.definitionId, context: request.context }),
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
  return runId
}

/** 运行在本进程内立即完成；真实的运行读取仍走共享 Harness，候选校验因此保持一致。 */
function fakeAgent(ctx: TestApp, outputFor: OutputFactory): FakeAgent {
  const calls: CreateRunInput[] = []
  return {
    calls,
    async createRun(request) {
      calls.push(request)
      const runId = newId('agentRun')
      const output = await outputFor(request, runId)
      insertCompletedRun(ctx, request, output, runId)
      const run = await ctx.services.agent.harness.getRun(runId)
      if (run === null) throw new Error('inserted run missing')
      return run
    },
    getRun: (runId) => ctx.services.agent.harness.getRun(runId)
  }
}

function unusedAgent(): FakeAgent {
  const calls: CreateRunInput[] = []
  return {
    calls,
    async createRun() {
      throw new Error('unexpected agent run')
    },
    async getRun() {
      return null
    }
  }
}

function plannerWith(ctx: TestApp, agent: Pick<AgentHarness, 'createRun' | 'getRun'>) {
  return new PreparationPlannerService({
    db: ctx.db,
    clock: ctx.clock,
    audit: ctx.services.audit,
    events: ctx.eventStore,
    documents: ctx.services.live2dDocuments,
    editRuns: ctx.services.live2dEditRuns,
    projects: ctx.services.live2dProjects,
    connections: ctx.services.providerConnections,
    agent
  })
}

function readyArtWith(ctx: TestApp, agent: Pick<AgentHarness, 'createRun' | 'getRun'>) {
  return new ReadyArtService({
    db: ctx.db,
    clock: ctx.clock,
    documents: ctx.services.live2dDocuments,
    projects: ctx.services.live2dProjects,
    editRuns: ctx.services.live2dEditRuns,
    assets: ctx.services.assets,
    connections: ctx.services.providerConnections,
    agent,
    preparation: ctx.services.live2dPreparation
  })
}

function chatConnection(ctx: TestApp): { connectionId: string; modelId: string } {
  const connection = ctx.services.providerConnections.create(
    {
      label: 'Mock chat',
      kind: 'chat',
      adapter: 'mock',
      enabled: true,
      capabilities: {
        schemaVersion: 'provider-capabilities/1',
        chat: { maxImages: 0, maxPromptChars: 20_000, supportsVision: false }
      }
    },
    IDS
  )
  return { connectionId: connection.id, modelId: 'mock-chat' }
}

async function generatedCandidate(
  ctx: TestApp,
  runId: string,
  color: { r: number; g: number; b: number }
): Promise<{ assetId: string; width: number; height: number }> {
  const bytes = await png(512, 896, color)
  const { asset } = await ctx.services.assets.ingestGenerated({
    bytes,
    mimeType: 'image/png',
    sourceRef: readyArtSourceRef(runId),
    modelRef: 'mock-image/1'
  })
  return { assetId: asset.id, width: asset.width ?? 512, height: asset.height ?? 896 }
}

async function uploadedAsset(ctx: TestApp, color: { r: number; g: number; b: number }): Promise<string> {
  const { asset } = await ctx.services.assets.ingestUpload({
    bytes: await png(512, 896, color),
    declaredMime: 'image/png',
    originalName: `uploaded-${color.r}-${color.g}-${color.b}.png`,
    requestId: IDS.requestId,
    traceId: IDS.traceId
  })
  return asset.id
}

async function waitFor<T>(read: () => T | null, timeoutMs = 5_000): Promise<T> {
  const started = Date.now()
  for (;;) {
    const value = read()
    if (value !== null) return value
    if (Date.now() - started > timeoutMs) throw new Error('condition was not met')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

async function waitForEditRuns(ctx: TestApp, documentId: string, count: number): Promise<Live2DEditRunDto[]> {
  return waitFor(() => {
    const items = ctx.services.live2dEditRuns.listForDocument(documentId)
    return items.length >= count ? items : null
  })
}

async function waitForError(errors: string[], code: string): Promise<void> {
  await waitFor(() => (errors.some((message) => message.includes(code)) ? true : null))
}

function candidateOf(runs: readonly Live2DEditRunDto[], candidateIndex: number): Live2DEditRunDto {
  const run = runs.find((entry) => entry.context.candidateIndex === candidateIndex)
  if (run === undefined) throw new Error(`missing candidate ${candidateIndex}`)
  return run
}

async function waitForAudit(ctx: TestApp, versionId: string, auditId: string): Promise<Live2DAuditDto> {
  return waitFor(() => {
    const audit = ctx.services.live2dPreparation.getAudit(versionId, auditId)
    return audit.status === 'queued' || audit.status === 'running' ? null : audit
  }, 10_000)
}

function operationRows(ctx: TestApp, documentId: string) {
  return ctx.db
    .prepare(
      `select id, source, edit_run_id from live2d_edit_operations
       where document_id = ? order by sequence asc`
    )
    .all(documentId) as Array<{ id: string; source: string; edit_run_id: string | null }>
}

function capturedErrors(): { messages: string[]; restore(): void } {
  const messages: string[] = []
  const spy = vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    messages.push(args.map((arg) => (arg instanceof Error ? arg.message : JSON.stringify(arg))).join(' '))
  })
  return { messages, restore: () => spy.mockRestore() }
}

function modelPlanPayload(summary: string, overrides: Partial<PreparationSpec> = {}): PreparationSpec {
  return {
    ...buildPreparationSpec({ target: TARGET, identityAnchors: ['银色短发'] }),
    summary,
    ...overrides
  }
}

describe('preparation spec planning', () => {
  it('preserves identity, pose, body range, background and negative constraints deterministically', () => {
    const input = { target: TARGET, identityAnchors: ['银色短发', '红色围巾'], notes: '禁止镜头裁切' }
    const spec = buildPreparationSpec(input)

    expect(preparationPlanOutputSchema.safeParse(spec).success).toBe(true)
    expect(spec.target).toEqual(TARGET)
    expect(spec.identityAnchors).toEqual(['银色短发', '红色围巾'])
    expect(JSON.stringify(spec)).toContain('银色短发')

    const pose = spec.promptBlocks.find((block) => block.id === 'pose.body_range')
    expect(pose?.text).toContain('完整全身')
    expect(pose?.text).toContain('双手完整可见')
    const background = spec.promptBlocks.find((block) => block.id === 'background.separation')
    expect(background?.text).toContain('透明')
    expect(spec.promptBlocks.find((block) => block.id === 'source.notes')?.text).toBe('禁止镜头裁切')

    for (const constraint of ['裁切', '拼版', '遮挡', '文字', '道具']) {
      expect(spec.negativeRules.join('\n')).toContain(constraint)
    }

    const repeat = buildPreparationSpec(input)
    expect(preparationPlanHash(repeat)).toBe(preparationPlanHash(spec))

    const changed = buildPreparationSpec({
      ...input,
      target: { ...TARGET, bodyRange: 'bust', background: 'solid' }
    })
    expect(preparationPlanHash(changed)).not.toBe(preparationPlanHash(spec))
    expect(changed.promptBlocks.find((block) => block.id === 'pose.body_range')?.text).toContain('胸像')
    expect(changed.promptBlocks.find((block) => block.id === 'background.separation')?.text).toContain('纯色')
    expect(changed.negativeRules).toContain('禁止透明背景、残留抠图边缘与背景渐变')
  })

  it('stores the deterministic plan once and keeps the hash stable across repeated requests', async () => {
    const { ctx, seed } = await fixture()
    try {
      const planner = plannerWith(ctx, unusedAgent())
      const input = { target: TARGET, identityAnchors: ['银色短发'] }
      const first = await planner.plan(seed.live2dProjectVersionId, input, 'plan-deterministic-1', IDS)
      expect(first.agentRunId).toBeNull()
      expect(first.planHash).toMatch(/^[0-9a-f]{64}$/)

      const document = preparationDocument(ctx, seed)
      expect(document.state.planHash).toBe(first.planHash)
      const plan = readPreparationPlan(document.state)
      expect(plan).not.toBeNull()
      expect(plan?.target).toEqual(TARGET)
      expect(plan?.identityAnchors).toEqual(['银色短发'])
      expect(operationRows(ctx, document.id)).toHaveLength(1)
      expect(operationRows(ctx, document.id)[0]?.source).toBe('manual')

      const replay = await planner.plan(seed.live2dProjectVersionId, input, 'plan-deterministic-1', IDS)
      expect(replay).toEqual(first)
      expect(operationRows(ctx, document.id)).toHaveLength(1)

      const changed = await planner.plan(
        seed.live2dProjectVersionId,
        { target: { ...TARGET, bodyRange: 'half_body' } },
        'plan-deterministic-2',
        IDS
      )
      expect(changed.planHash).not.toBe(first.planHash)
      expect(operationRows(ctx, document.id)).toHaveLength(2)
      expect(readPreparationPlan(preparationDocument(ctx, seed).state)?.target.bodyRange).toBe('half_body')
    } finally {
      await ctx.close()
    }
  })

  it('previews a model-refined plan as an edit run and writes the document only after acceptance', async () => {
    const { ctx, seed } = await fixture()
    try {
      const connection = chatConnection(ctx)
      const refined = modelPlanPayload('模型细化的规格')
      const agent = fakeAgent(ctx, () => proposalOutput(LIVE2D_PREPARATION_PLAN_PROPOSAL_SCHEMA, refined))
      const planner = plannerWith(ctx, agent)
      const started = await planner.plan(
        seed.live2dProjectVersionId,
        { target: TARGET, identityAnchors: ['银色短发'], model: connection },
        'plan-model-1',
        IDS
      )
      expect(started.agentRunId).toMatch(/^arun_/)
      expect(agent.calls[0]?.context).toMatchObject({ planHash: started.planHash })

      const base = preparationDocument(ctx, seed)
      expect(base.state.planHash).toBe(started.planHash)
      expect(readPreparationPlan(base.state)?.summary).not.toBe('模型细化的规格')

      const runs = await waitForEditRuns(ctx, base.id, 1)
      expect(runs).toHaveLength(1)
      const candidate = runs[0]!
      expect(candidate).toMatchObject({
        agentRunId: started.agentRunId,
        documentId: base.id,
        operationSource: 'ai',
        status: 'preview_ready',
        proposalSchema: LIVE2D_PREPARATION_PLAN_PROPOSAL_SCHEMA,
        baseContentHash: base.contentHash
      })
      const candidateState = candidate.candidateState as {
        plan?: PreparationSpec
        planHash?: string
        identityAnchors?: string[]
      } | null
      expect(candidateState?.plan?.summary).toBe('模型细化的规格')
      expect(candidateState?.planHash).toBe(hashCanonical(refined))
      expect(candidateState?.identityAnchors).toEqual(refined.identityAnchors)

      const unchanged = preparationDocument(ctx, seed)
      expect(unchanged.contentHash).toBe(base.contentHash)
      expect(unchanged.rowVersion).toBe(base.rowVersion)
      expect(operationRows(ctx, unchanged.id)).toHaveLength(1)

      const accepted = ctx.services.live2dEditRuns.accept(
        unchanged.id,
        candidate.id,
        unchanged.rowVersion,
        IDS
      )
      expect(accepted.state.planHash).toBe(hashCanonical(refined))
      expect(readPreparationPlan(accepted.state)?.summary).toBe('模型细化的规格')
      const operations = operationRows(ctx, accepted.id)
      expect(operations).toHaveLength(2)
      expect(operations.at(-1)).toMatchObject({ source: 'ai', edit_run_id: candidate.id })
    } finally {
      await ctx.close()
    }
  })

  it('records only one refinement candidate when the same plan request is replayed', async () => {
    const { ctx, seed } = await fixture()
    try {
      const connection = chatConnection(ctx)
      const planner = plannerWith(
        ctx,
        fakeAgent(ctx, () =>
          proposalOutput(LIVE2D_PREPARATION_PLAN_PROPOSAL_SCHEMA, modelPlanPayload('模型细化的规格'))
        )
      )
      const input = { target: TARGET, identityAnchors: ['银色短发'], model: connection }
      const first = await planner.plan(seed.live2dProjectVersionId, input, 'plan-replay-1', IDS)
      const [candidate] = await waitForEditRuns(ctx, seed.documentIds.preparation, 1)
      const unchanged = preparationDocument(ctx, seed)

      const replay = await planner.plan(seed.live2dProjectVersionId, input, 'plan-replay-1', IDS)
      expect(replay.agentRunId).toBe(first.agentRunId)
      expect(replay.planHash).toBe(first.planHash)
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(ctx.services.live2dEditRuns.listForDocument(unchanged.id)).toHaveLength(1)
      expect(ctx.services.live2dEditRuns.listForDocument(unchanged.id)[0]?.id).toBe(candidate?.id)
      expect(preparationDocument(ctx, seed).contentHash).toBe(unchanged.contentHash)
    } finally {
      await ctx.close()
    }
  })

  it('rejects refined plans that change locked blocks, negative rules or identity anchors', async () => {
    const { ctx, seed } = await fixture()
    try {
      const connection = chatConnection(ctx)
      const baseSpec = buildPreparationSpec({ target: TARGET })
      const cases = [
        {
          key: 'plan-drop-block',
          reason: 'LOCKED_BLOCKS_CHANGED',
          plan: {
            ...baseSpec,
            summary: '删除了锁定块',
            promptBlocks: baseSpec.promptBlocks.filter((block) => block.id !== 'layout.single_subject')
          }
        },
        {
          key: 'plan-change-block-text',
          reason: 'LOCKED_BLOCKS_CHANGED',
          plan: {
            ...baseSpec,
            summary: '改写了锁定块文本',
            promptBlocks: baseSpec.promptBlocks.map((block) =>
              block.id === 'pose.body_range' ? { ...block, text: '改成侧身构图' } : block
            )
          }
        },
        {
          key: 'plan-drop-rules',
          reason: 'NEGATIVE_RULES_CHANGED',
          plan: { ...baseSpec, summary: '缺少负向规则', negativeRules: [] }
        },
        {
          key: 'plan-change-anchors',
          reason: 'IDENTITY_ANCHORS_CHANGED',
          plan: {
            ...baseSpec,
            summary: '改写了身份锚点',
            identityAnchors: [...baseSpec.identityAnchors, '红色围巾']
          }
        }
      ]
      for (const entry of cases) {
        const planner = plannerWith(
          ctx,
          fakeAgent(ctx, () => proposalOutput(LIVE2D_PREPARATION_PLAN_PROPOSAL_SCHEMA, entry.plan))
        )
        const started = await planner.plan(
          seed.live2dProjectVersionId,
          { target: TARGET, model: connection },
          entry.key,
          IDS
        )
        await waitFor(() => {
          const row = ctx.db
            .prepare(
              `select metadata_json from audit_events
               where action = 'live2d_plan.refinement_rejected' and target_id = ?`
            )
            .get(started.agentRunId) as { metadata_json: string } | undefined
          if (row === undefined) return null
          const metadata = JSON.parse(row.metadata_json) as { reason?: string }
          return metadata.reason === entry.reason ? true : null
        })
        expect(ctx.services.live2dEditRuns.listForDocument(seed.documentIds.preparation)).toEqual([])
        expect(readPreparationPlan(preparationDocument(ctx, seed).state)?.summary).not.toBe(
          entry.plan.summary
        )
      }

      const duplicateBlocks = {
        ...baseSpec,
        summary: '重复的块 id',
        promptBlocks: [...baseSpec.promptBlocks, { ...baseSpec.promptBlocks[0]!, locked: false }]
      }
      const duplicatePlanner = plannerWith(
        ctx,
        fakeAgent(ctx, () => proposalOutput(LIVE2D_PREPARATION_PLAN_PROPOSAL_SCHEMA, duplicateBlocks))
      )
      await duplicatePlanner.plan(
        seed.live2dProjectVersionId,
        { target: TARGET, model: connection },
        'plan-duplicate-blocks',
        IDS
      )
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(ctx.services.live2dEditRuns.listForDocument(seed.documentIds.preparation)).toEqual([])
      expect(readPreparationPlan(preparationDocument(ctx, seed).state)?.summary).not.toBe('重复的块 id')
    } finally {
      await ctx.close()
    }
  })
})

describe('ready-art candidates', () => {
  it('records every generated candidate as its own edit run with before and after assets', async () => {
    const { ctx, seed } = await fixture()
    try {
      const connection = chatConnection(ctx)
      const deterministic = await plannerWith(ctx, unusedAgent()).plan(
        seed.live2dProjectVersionId,
        { target: TARGET, identityAnchors: ['银色短发'] },
        'ready-plan-1',
        IDS
      )
      const colors = [
        { r: 30, g: 80, b: 160 },
        { r: 160, g: 60, b: 40 },
        { r: 40, g: 150, b: 90 },
        { r: 150, g: 140, b: 30 }
      ]
      const generatedAssets: string[] = []
      const agent = fakeAgent(ctx, async (request, runId) => {
        const index = Number(request.context.candidateIndex)
        const color = colors[index]
        if (color === undefined) throw new Error(`missing color ${index}`)
        const candidate = await generatedCandidate(ctx, runId, color)
        generatedAssets[index] = candidate.assetId
        return proposalOutput(LIVE2D_PREPARATION_READY_ART_PROPOSAL_SCHEMA, {
          schemaVersion: 'live2d-ready-art-generation/1',
          candidates: [candidate],
          providerVersion: 'mock-image/1'
        })
      })
      const readyArt = readyArtWith(ctx, agent)

      const wrongPlan = await rejectionOf(() =>
        readyArt.generateCandidate(
          seed.live2dProjectVersionId,
          { planHash: 'a'.repeat(64), candidateIndex: 0 },
          'ready-wrong-plan',
          IDS
        )
      )
      expect(wrongPlan.code).toBe('REQUEST_INVALID')

      const document = preparationDocument(ctx, seed)
      const started = []
      for (const candidateIndex of [0, 1, 2]) {
        const result = await readyArt.generateCandidate(
          seed.live2dProjectVersionId,
          { planHash: deterministic.planHash, candidateIndex },
          `ready-run-${candidateIndex}`,
          IDS
        )
        expect(result.agentRunId).toMatch(/^arun_/)
        expect(result.editRunId).toBeNull()
        started.push(result.agentRunId)
      }
      expect(new Set(started).size).toBe(3)

      const runs = await waitForEditRuns(ctx, document.id, 3)
      expect(runs).toHaveLength(3)
      for (const candidateIndex of [0, 1, 2]) {
        const assetId = generatedAssets[candidateIndex]!
        const run = candidateOf(runs, candidateIndex)
        expect(run).toMatchObject({
          agentRunId: started[candidateIndex],
          documentId: document.id,
          operationSource: 'ai',
          status: 'preview_ready',
          proposalSchema: LIVE2D_PREPARATION_READY_ART_PROPOSAL_SCHEMA,
          baseRowVersion: document.rowVersion,
          baseContentHash: document.contentHash,
          beforeAssetIds: [],
          afterAssetIds: [assetId]
        })
        expect(run.candidateState).toMatchObject({
          planHash: deterministic.planHash,
          target: TARGET,
          layerReadyArtAssetId: assetId
        })
        expect(run.evidence).toMatchObject({
          planHash: deterministic.planHash,
          providerConnectionId: connection.connectionId,
          providerModelId: connection.modelId
        })
        expect(run.context.candidateIndex).toBe(candidateIndex)
        const runRow = ctx.db
          .prepare('select definition_id from agent_runs where id = ?')
          .get(run.agentRunId) as { definition_id: string }
        expect(runRow.definition_id).toBe(LIVE2D_PREPARATION_READY_ART_ID)
      }

      const first = candidateOf(runs, 0)
      const accepted = ctx.services.live2dEditRuns.accept(document.id, first.id, document.rowVersion, IDS)
      expect(accepted.state.layerReadyArtAssetId).toBe(generatedAssets[0])
      const acceptedOperation = operationRows(ctx, document.id).at(-1)
      expect(acceptedOperation).toMatchObject({ source: 'ai', edit_run_id: first.id })

      const second = candidateOf(runs, 1)
      const stale = thrownError(() =>
        ctx.services.live2dEditRuns.accept(document.id, second.id, accepted.rowVersion, IDS)
      )
      expect(stale.code).toBe('LIVE2D_EDIT_RUN_STALE')

      const followUp = await readyArt.generateCandidate(
        seed.live2dProjectVersionId,
        { planHash: deterministic.planHash, candidateIndex: 3 },
        'ready-run-3',
        IDS
      )
      expect(followUp.agentRunId).toMatch(/^arun_/)
      const withFollowUp = await waitForEditRuns(ctx, document.id, 4)
      const third = candidateOf(withFollowUp, 3)
      expect(third.beforeAssetIds).toEqual([generatedAssets[0]])
      expect(third.afterAssetIds).toEqual([generatedAssets[3]])
    } finally {
      await ctx.close()
    }
  })

  it('rejects generation when the stored plan does not hash to its planHash', async () => {
    const { ctx, seed } = await fixture()
    try {
      const deterministic = await plannerWith(ctx, unusedAgent()).plan(
        seed.live2dProjectVersionId,
        { target: TARGET, identityAnchors: ['银色短发'] },
        'ready-tampered-plan',
        IDS
      )
      const document = preparationDocument(ctx, seed)
      const plan = readPreparationPlan(document.state)!
      const tampered = ctx.services.live2dDocuments.patch(
        document.id,
        { state: { ...document.state, plan: { ...plan, summary: '未同步 hash 的规格' } } },
        document.rowVersion,
        IDS
      )
      const readyArt = readyArtWith(ctx, unusedAgent())
      const rejected = await rejectionOf(() =>
        readyArt.generateCandidate(
          seed.live2dProjectVersionId,
          { planHash: deterministic.planHash, candidateIndex: 0 },
          'ready-tampered-plan-run',
          IDS
        )
      )
      expect(rejected.code).toBe('REQUEST_INVALID')
      expect(String(rejected.details.reason)).toContain('plan hash')
      expect(ctx.services.live2dEditRuns.listForDocument(tampered.id)).toEqual([])
    } finally {
      await ctx.close()
    }
  })

  it('rejects candidates whose assets were not generated by the same run', async () => {
    const { ctx, seed } = await fixture()
    try {
      chatConnection(ctx)
      const deterministic = await plannerWith(ctx, unusedAgent()).plan(
        seed.live2dProjectVersionId,
        { target: TARGET },
        'ready-provenance-plan',
        IDS
      )
      const foreignAssetId = await uploadedAsset(ctx, { r: 10, g: 20, b: 30 })
      const readyArt = readyArtWith(
        ctx,
        fakeAgent(ctx, () =>
          proposalOutput(LIVE2D_PREPARATION_READY_ART_PROPOSAL_SCHEMA, {
            schemaVersion: 'live2d-ready-art-generation/1',
            candidates: [{ assetId: foreignAssetId, width: 512, height: 896 }],
            providerVersion: 'mock-image/1'
          })
        )
      )
      const errors = capturedErrors()
      try {
        await readyArt.generateCandidate(
          seed.live2dProjectVersionId,
          { planHash: deterministic.planHash, candidateIndex: 0 },
          'ready-foreign-asset',
          IDS
        )
        await waitForError(errors.messages, 'LIVE2D_AUDIT_INVALID_OUTPUT')
        expect(ctx.services.live2dEditRuns.listForDocument(seed.documentIds.preparation)).toEqual([])
      } finally {
        errors.restore()
      }
    } finally {
      await ctx.close()
    }
  })

  it('rejects a run that returns more than one candidate', async () => {
    const { ctx, seed } = await fixture()
    try {
      chatConnection(ctx)
      const deterministic = await plannerWith(ctx, unusedAgent()).plan(
        seed.live2dProjectVersionId,
        { target: TARGET },
        'ready-multi-plan',
        IDS
      )
      const readyArt = readyArtWith(
        ctx,
        fakeAgent(ctx, async (request, runId) => {
          const first = await generatedCandidate(ctx, runId, { r: 1, g: 2, b: 3 })
          const second = await generatedCandidate(ctx, runId, { r: 4, g: 5, b: 6 })
          return proposalOutput(LIVE2D_PREPARATION_READY_ART_PROPOSAL_SCHEMA, {
            schemaVersion: 'live2d-ready-art-generation/1',
            candidates: [first, second],
            providerVersion: 'mock-image/1'
          })
        })
      )
      const errors = capturedErrors()
      try {
        await readyArt.generateCandidate(
          seed.live2dProjectVersionId,
          { planHash: deterministic.planHash, candidateIndex: 0 },
          'ready-multi-candidate',
          IDS
        )
        await waitForError(errors.messages, 'LIVE2D_AUDIT_INVALID_OUTPUT')
        expect(ctx.services.live2dEditRuns.listForDocument(seed.documentIds.preparation)).toEqual([])
      } finally {
        errors.restore()
      }
    } finally {
      await ctx.close()
    }
  })

  it('reconciles a completed ready-art run that never recorded a candidate', async () => {
    const { ctx, seed } = await fixture()
    try {
      const deterministic = await plannerWith(ctx, unusedAgent()).plan(
        seed.live2dProjectVersionId,
        { target: TARGET },
        'ready-reconcile-plan',
        IDS
      )
      const document = preparationDocument(ctx, seed)
      const plan = readPreparationPlan(document.state)!
      const runId = newId('agentRun')
      const idempotencyKey = `ready-reconcile-${runId}`
      const candidate = await generatedCandidate(ctx, runId, { r: 90, g: 40, b: 20 })
      const request: CreateRunInput = {
        definitionId: LIVE2D_PREPARATION_READY_ART_ID,
        definitionVersion: LIVE2D_PREPARATION_DEFINITION_VERSION,
        scope: { kind: 'live2dDocument', id: document.id },
        context: {
          projectVersionId: seed.live2dProjectVersionId,
          documentId: document.id,
          documentKind: 'preparation',
          target: TARGET,
          planHash: deterministic.planHash,
          candidateIndex: 0,
          plan,
          identityAnchors: plan.identityAnchors
        },
        provider: null,
        idempotencyKey
      }
      insertCompletedRun(
        ctx,
        request,
        proposalOutput(LIVE2D_PREPARATION_READY_ART_PROPOSAL_SCHEMA, {
          schemaVersion: 'live2d-ready-art-generation/1',
          candidates: [candidate],
          providerVersion: 'mock-image/1'
        }),
        runId
      )
      expect(ctx.services.live2dEditRuns.listForDocument(document.id)).toEqual([])

      const readyArt = readyArtWith(ctx, ctx.services.agent.harness)
      await readyArt.reconcile()
      const runs = ctx.services.live2dEditRuns.listForDocument(document.id)
      expect(runs).toHaveLength(1)
      expect(runs[0]).toMatchObject({
        agentRunId: runId,
        status: 'preview_ready',
        afterAssetIds: [candidate.assetId]
      })

      await readyArt.reconcile()
      expect(ctx.services.live2dEditRuns.listForDocument(document.id)).toHaveLength(1)
    } finally {
      await ctx.close()
    }
  })

  it('marks existing AI candidates stale with audit and event entries when the plan changes', async () => {
    const { ctx, seed } = await fixture()
    try {
      chatConnection(ctx)
      const firstPlan = await plannerWith(ctx, unusedAgent()).plan(
        seed.live2dProjectVersionId,
        { target: TARGET },
        'ready-stale-plan-1',
        IDS
      )
      const readyArt = readyArtWith(
        ctx,
        fakeAgent(ctx, async (request, runId) => {
          const candidate = await generatedCandidate(ctx, runId, { r: 20, g: 60, b: 100 })
          return proposalOutput(LIVE2D_PREPARATION_READY_ART_PROPOSAL_SCHEMA, {
            schemaVersion: 'live2d-ready-art-generation/1',
            candidates: [candidate],
            providerVersion: 'mock-image/1'
          })
        })
      )
      await readyArt.generateCandidate(
        seed.live2dProjectVersionId,
        { planHash: firstPlan.planHash, candidateIndex: 0 },
        'ready-stale-candidate',
        IDS
      )
      const [recorded] = await waitForEditRuns(ctx, seed.documentIds.preparation, 1)
      expect(recorded?.status).toBe('preview_ready')

      await plannerWith(ctx, unusedAgent()).plan(
        seed.live2dProjectVersionId,
        { target: { ...TARGET, bodyRange: 'bust' } },
        'ready-stale-plan-2',
        IDS
      )
      const [stale] = ctx.services.live2dEditRuns.listForDocument(seed.documentIds.preparation)
      expect(stale?.status).toBe('stale')
      const audit = ctx.db
        .prepare("select count(*) as count from audit_events where action = 'live2d_edit_run.stale'")
        .get() as { count: number }
      expect(audit.count).toBe(1)
      const event = ctx.db
        .prepare("select count(*) as count from event_log where type = 'live2d.edit_run.stale'")
        .get() as { count: number }
      expect(event.count).toBe(1)
    } finally {
      await ctx.close()
    }
  })
})

describe('ready-art generation callback', () => {
  it('generates exactly one image with real asset provenance and includes target notes', async () => {
    const { ctx, seed } = await fixture()
    try {
      const target = { ...TARGET, notes: '备注：双手自然下垂，围巾保持在胸前' }
      const deterministic = await plannerWith(ctx, unusedAgent()).plan(
        seed.live2dProjectVersionId,
        { target },
        'ready-callback-plan',
        IDS
      )
      let captured: ImageRequest | null = null
      const imageProvider: ImageProvider = {
        kind: 'image',
        async generate(request) {
          captured = request
          const data = await png(512, 896, { r: 70, g: 30, b: 120 })
          return {
            images: [
              {
                data,
                mimeType: 'image/png',
                sha256: sha256Hex(data),
                width: 512,
                height: 896
              }
            ],
            model: 'mock-image/1',
            providerRequestId: null
          }
        }
      }
      const fakeConnections = {
        list: () => [{ id: 'conn_image', enabled: true, model: null, models: [] }],
        resolveModel: () => ({
          providerConnectionId: 'conn_image',
          modelId: 'mock-image',
          adapter: 'mock',
          capabilities: { schemaVersion: 'provider-capabilities/1' }
        })
      } as unknown as Pick<ProviderConnectionService, 'list' | 'resolveModel'>
      const fakeRegistry = {
        image: async () => imageProvider
      } as unknown as Pick<ProviderRegistry, 'image'>
      const callback = createReadyArtGenerateCallback({
        documents: ctx.services.live2dDocuments,
        assets: ctx.services.assets,
        connections: fakeConnections,
        registry: fakeRegistry,
        sourceArtworkAssetId: () => seed.primaryArtworkAssetId
      })
      const runId = newId('agentRun')
      const result = await callback(
        { projectVersionId: seed.live2dProjectVersionId, planHash: deterministic.planHash, count: 1 },
        { runId, signal: new AbortController().signal }
      )
      expect(result.candidates).toHaveLength(1)
      expect(captured).not.toBeNull()
      expect(captured!.count).toBe(1)
      expect(captured!.prompt).toContain('备注：双手自然下垂，围巾保持在胸前')
      expect(captured!.prompt).toContain('保持来源立绘')
      expect(captured!.negativePrompt).toContain('拼版')
      expect(captured!.referenceImages?.[0]?.role).toBe('identity_reference')

      const provenance = ctx.db
        .prepare(
          `select source_kind, source_ref from asset_provenance
           where asset_id = ? order by created_at desc limit 1`
        )
        .get(result.candidates[0]!.assetId) as { source_kind: string; source_ref: string }
      expect(provenance).toEqual({
        source_kind: 'ai_generated',
        source_ref: readyArtSourceRef(runId)
      })

      const rejected = await rejectionOf(async () =>
        callback(
          { projectVersionId: seed.live2dProjectVersionId, planHash: deterministic.planHash, count: 2 },
          { runId: newId('agentRun'), signal: new AbortController().signal }
        )
      )
      expect(rejected.code).toBe('REQUEST_INVALID')
    } finally {
      await ctx.close()
    }
  })
})

describe('manual ready-art upload', () => {
  it('writes one manual preparation edit and audits the upload without any model provider', async () => {
    const { ctx, seed } = await fixture()
    try {
      const beforeTarget = preparationDocument(ctx, seed)
      const targetDocument = ctx.services.live2dDocuments.patch(
        beforeTarget.id,
        { state: { ...beforeTarget.state, target: TARGET } },
        beforeTarget.rowVersion,
        IDS
      )
      const readyArt = readyArtWith(ctx, ctx.services.agent.harness)
      const uploaded = await readyArt.uploadReadyArt(
        targetDocument.id,
        { bytes: transparentSingle.bytes, mediaType: 'image/png', originalName: 'ready-art.png' },
        targetDocument.rowVersion,
        'upload-key-1',
        IDS
      )
      expect(uploaded.assetId).toMatch(/^ast_/)
      expect(uploaded.auditId).toMatch(/^l2daud_/)

      const after = preparationDocument(ctx, seed)
      expect(after.state.layerReadyArtAssetId).toBe(uploaded.assetId)
      expect(after.state.auditSubjectAssetId).toBe(uploaded.assetId)
      const operations = operationRows(ctx, after.id)
      expect(operations).toHaveLength(2)
      expect(operations.at(-1)).toMatchObject({ source: 'manual', edit_run_id: null })
      expect(ctx.services.live2dEditRuns.listForDocument(after.id)).toEqual([])

      const audit = await waitForAudit(ctx, seed.live2dProjectVersionId, uploaded.auditId)
      expect(audit.status).toBe('preview_ready')
      expect(audit.subjectAssetId).toBe(uploaded.assetId)
      expect(audit.report?.target).toEqual(TARGET)
      expect(operationRows(ctx, after.id)).toHaveLength(2)

      const operationsAfterAudit = operationRows(ctx, after.id)
      const replay = await readyArt.uploadReadyArt(
        after.id,
        { bytes: transparentSingle.bytes, mediaType: 'image/png', originalName: 'ready-art.png' },
        targetDocument.rowVersion,
        'upload-key-1',
        IDS
      )
      expect(replay).toEqual(uploaded)
      expect(operationRows(ctx, after.id)).toEqual(operationsAfterAudit)

      const wrongType = await rejectionOf(() =>
        readyArt.uploadReadyArt(
          after.id,
          {
            bytes: transparentSingle.bytes,
            mediaType: 'image/webp' as unknown as 'image/png',
            originalName: 'ready-art.webp'
          },
          preparationDocument(ctx, seed).rowVersion,
          'upload-key-2',
          IDS
        )
      )
      expect(wrongType.code).toBe('REQUEST_INVALID')

      const tooLarge = await rejectionOf(() =>
        readyArt.uploadReadyArt(
          after.id,
          {
            bytes: Buffer.alloc(MAX_IMAGE_BYTES + 1),
            mediaType: 'image/png',
            originalName: 'ready-art-large.png'
          },
          preparationDocument(ctx, seed).rowVersion,
          'upload-key-3',
          IDS
        )
      )
      expect(tooLarge.code).toBe('ASSET_TOO_LARGE')

      const staleMatch = await rejectionOf(async () =>
        readyArt.uploadReadyArt(
          after.id,
          {
            bytes: await png(128, 192, { r: 120, g: 30, b: 40 }),
            mediaType: 'image/png',
            originalName: 'ready-art-new.png'
          },
          preparationDocument(ctx, seed).rowVersion - 1,
          'upload-key-4',
          IDS
        )
      )
      expect(staleMatch.code).toBe('ROW_VERSION_CONFLICT')

      const secondVersion = ctx.services.live2dProjects.createVersion(
        seed.live2dProjectId,
        { sourceArtVersionId: seed.primaryArtVersionIds[0], allowDuplicateSource: false },
        seed.live2dProjectRowVersion,
        IDS
      )
      const unprepared = ctx.services.live2dProjects
        .listDocuments(secondVersion.id)
        .find((document) => document.kind === 'preparation')!
      const missingTarget = await rejectionOf(() =>
        readyArt.uploadReadyArt(
          unprepared.id,
          { bytes: transparentSingle.bytes, mediaType: 'image/png', originalName: 'no-target.png' },
          unprepared.rowVersion,
          'upload-key-5',
          IDS
        )
      )
      expect(missingTarget.code).toBe('REQUEST_INVALID')
      expect(missingTarget.details).toMatchObject({
        reason: 'preparation target is required before upload'
      })
    } finally {
      await ctx.close()
    }
  })

  it('audits the uploaded bytes even when the document subject is a different image', async () => {
    const { ctx, seed } = await fixture()
    try {
      const initial = preparationDocument(ctx, seed)
      const prepared = ctx.services.live2dDocuments.patch(
        initial.id,
        {
          state: {
            ...initial.state,
            subjectAssetId: seed.primaryArtworkAssetId,
            target: TARGET
          }
        },
        initial.rowVersion,
        IDS
      )
      const source = ctx.services.assets.getAsset(seed.primaryArtworkAssetId)
      expect(source.width).toBe(320)
      expect(source.height).toBe(480)

      const readyArt = readyArtWith(ctx, ctx.services.agent.harness)
      const uploaded = await readyArt.uploadReadyArt(
        prepared.id,
        { bytes: transparentSingle.bytes, mediaType: 'image/png', originalName: 'ready-art.png' },
        prepared.rowVersion,
        'upload-subject-1',
        IDS
      )
      const audit = await waitForAudit(ctx, seed.live2dProjectVersionId, uploaded.auditId)
      expect(audit.status).toBe('preview_ready')
      expect(audit.subjectAssetId).toBe(uploaded.assetId)
      const resolution = audit.report?.checks.find((check) => check.id === 'resolution.min')
      expect(resolution?.message).toContain('1024x1024')
      expect(resolution?.status).toBe('pass')

      const after = preparationDocument(ctx, seed)
      expect(after.state.subjectAssetId).toBe(seed.primaryArtworkAssetId)
      expect(after.state.auditSubjectAssetId).toBe(uploaded.assetId)
      expect(after.state.layerReadyArtAssetId).toBe(uploaded.assetId)
      expect(operationRows(ctx, after.id)).toHaveLength(2)
    } finally {
      await ctx.close()
    }
  })
})

describe('live2d preparation planning and ready-art routes', () => {
  it('starts plan and ready-art runs with 202 without waiting for providers', async () => {
    const { ctx, seed } = await fixture()
    try {
      const document = preparationDocument(ctx, seed)
      const planUrl = `/api/v1/live2d-documents/${document.id}/preparation-plan-runs`

      const missingKey = await ctx.app.inject({
        method: 'POST',
        url: planUrl,
        headers: ctx.auth,
        payload: { target: TARGET }
      })
      expect(missingKey.statusCode).toBe(428)

      const planned = await ctx.app.inject({
        method: 'POST',
        url: planUrl,
        headers: { ...ctx.auth, 'idempotency-key': 'plan-route-0001' },
        payload: { target: TARGET }
      })
      expect(planned.statusCode).toBe(202)
      const plan = planned.json<{ agentRunId: string | null; planHash: string }>()
      expect(plan.agentRunId).toBeNull()
      expect(plan.planHash).toMatch(/^[0-9a-f]{64}$/)
      expect(preparationDocument(ctx, seed).state.planHash).toBe(plan.planHash)

      const layersDocument = ctx.services.live2dDocuments.get(seed.documentIds.layers)
      const wrongKind = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/live2d-documents/${layersDocument.id}/preparation-plan-runs`,
        headers: { ...ctx.auth, 'idempotency-key': 'plan-route-0002' },
        payload: { target: TARGET }
      })
      expect(wrongKind.statusCode).toBe(400)

      chatConnection(ctx)
      const runsUrl = `/api/v1/live2d-documents/${document.id}/ready-art-runs`
      const started = await ctx.app.inject({
        method: 'POST',
        url: runsUrl,
        headers: { ...ctx.auth, 'idempotency-key': 'ready-route-0001' },
        payload: { planHash: plan.planHash, count: 2 }
      })
      expect(started.statusCode).toBe(202)
      const body = started.json<{
        items: Array<{ candidateIndex: number; agentRunId: string; editRunId: string | null }>
      }>()
      expect(body.items.map((item) => item.candidateIndex)).toEqual([0, 1])
      for (const item of body.items) {
        expect(item.agentRunId).toMatch(/^arun_/)
        expect(item.editRunId).toBeNull()
      }

      const listed = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/live2d-documents/${document.id}/edit-runs`,
        headers: ctx.auth
      })
      expect(listed.statusCode).toBe(200)
      expect(listed.json<{ items: unknown[] }>().items).toEqual([])
    } finally {
      await ctx.close()
    }
  })

  it('uploads ready art through multipart with If-Match and returns the asset and audit', async () => {
    const { ctx, seed } = await fixture()
    try {
      const current = preparationDocument(ctx, seed)
      const document = ctx.services.live2dDocuments.patch(
        current.id,
        { state: { ...current.state, target: TARGET } },
        current.rowVersion,
        IDS
      )
      const url = `/api/v1/live2d-documents/${document.id}/ready-art-uploads`
      const form = new FormData()
      form.append(
        'file',
        new Blob([new Uint8Array(transparentSingle.bytes)], { type: 'image/png' }),
        'ready-art.png'
      )
      const packed = await multipartPayload(form)

      const noMatch = await ctx.app.inject({
        method: 'POST',
        url,
        headers: { ...ctx.auth, 'idempotency-key': 'upload-route-0001', 'content-type': packed.contentType },
        payload: packed.payload
      })
      expect(noMatch.statusCode).toBe(428)

      const noKey = await ctx.app.inject({
        method: 'POST',
        url,
        headers: { ...ctx.auth, 'if-match': `"${document.rowVersion}"`, 'content-type': packed.contentType },
        payload: packed.payload
      })
      expect(noKey.statusCode).toBe(428)

      const uploaded = await ctx.app.inject({
        method: 'POST',
        url,
        headers: {
          ...ctx.auth,
          'if-match': `"${document.rowVersion}"`,
          'idempotency-key': 'upload-route-0001',
          'content-type': packed.contentType
        },
        payload: packed.payload
      })
      expect(uploaded.statusCode).toBe(202)
      const body = uploaded.json<{ assetId: string; auditId: string }>()
      expect(body.assetId).toMatch(/^ast_/)
      expect(body.auditId).toMatch(/^l2daud_/)
      expect(uploaded.headers.location).toBe(`/api/v1/assets/${body.assetId}`)

      const replay = await ctx.app.inject({
        method: 'POST',
        url,
        headers: {
          ...ctx.auth,
          'if-match': `"${document.rowVersion}"`,
          'idempotency-key': 'upload-route-0001',
          'content-type': packed.contentType
        },
        payload: packed.payload
      })
      expect(replay.statusCode).toBe(202)
      expect(replay.json()).toEqual(body)

      const wrongMedia = new FormData()
      wrongMedia.append(
        'file',
        new Blob([new Uint8Array(transparentSingle.bytes)], { type: 'image/webp' }),
        'ready-art.webp'
      )
      const wrongPacked = await multipartPayload(wrongMedia)
      const rejected = await ctx.app.inject({
        method: 'POST',
        url,
        headers: {
          ...ctx.auth,
          'if-match': `"${preparationDocument(ctx, seed).rowVersion}"`,
          'idempotency-key': 'upload-route-0002',
          'content-type': wrongPacked.contentType
        },
        payload: wrongPacked.payload
      })
      expect(rejected.statusCode).toBe(400)
      expect(rejected.json<ProblemJson>().error.code).toBe('REQUEST_INVALID')
    } finally {
      await ctx.close()
    }
  })
})
