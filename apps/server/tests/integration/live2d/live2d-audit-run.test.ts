import { describe, expect, it } from 'vitest'
import {
  SUITABILITY_CHECK_IDS,
  hashCanonical,
  isId,
  newId,
  type Live2DAuditDto,
  type StartLive2DAuditInput,
  type SuitabilityCheckId,
  type TargetRequirements
} from '@agent2live/contracts'
import type { AgentHarness } from '@agent2live/agent-runtime'
import type { AppError } from '../../../src/platform/errors'
import {
  LIVE2D_PREPARATION_AUDIT_MODEL_ID,
  LIVE2D_PREPARATION_AUDIT_PROPOSAL_SCHEMA,
  LIVE2D_PREPARATION_DEFINITION_VERSION,
  live2dPreparationAuditModelDefinition
} from '../../../src/domains/live2d/preparation/agent-definitions'
import { createLive2DHostDomain } from '../../../src/domains/live2d/agent-domain'
import { Live2DPreparationService } from '../../../src/domains/live2d/preparation/audit-service'
import {
  runScriptAudit,
  toScriptAuditToolResult,
  type ScriptAuditResult
} from '../../../src/domains/live2d/preparation/audit-script'
import type { RequestIds } from '../../../src/platform/services/request-ids'
import { createTestApp, type TestApp } from '../../helpers/app'
import { transparentSingle, twoSubjects } from '../../helpers/live2d-preparation-fixtures'
import { seedLive2DM0, type Live2DM0Seed } from '../../helpers/seed-live2d-m0'

const IDS: RequestIds = { requestId: 'live2d-audit-run-test', traceId: 'live2d-audit-run-test' }

const TARGET: TargetRequirements = {
  schemaVersion: 'live2d-target-requirements/1',
  bodyRange: 'full_body',
  requireHands: false,
  requireFeet: false,
  expressions: [],
  mouthShapes: 'basic',
  motionRange: 'medium',
  background: 'transparent'
}

const SEMANTIC_CHECKS = [
  'pose.occlusion',
  'expression.info',
  'text.presence',
  'props.risk',
  'identity.anchors'
]

interface ProblemJson {
  error: { code: string; details: Record<string, unknown> }
}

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

async function ingest(ctx: TestApp, bytes: Buffer, name: string): Promise<string> {
  const uploaded = await ctx.services.assets.ingestUpload({
    bytes,
    declaredMime: 'image/png',
    originalName: name,
    requestId: IDS.requestId,
    traceId: IDS.traceId
  })
  return uploaded.asset.id
}

function preparationDocument(ctx: TestApp, seed: Live2DM0Seed) {
  return ctx.services.live2dDocuments.get(seed.documentIds.preparation)
}

function patchPreparation(ctx: TestApp, seed: Live2DM0Seed, state: Record<string, unknown>) {
  const document = preparationDocument(ctx, seed)
  return ctx.services.live2dDocuments.patch(
    document.id,
    { state: { ...document.state, ...state } },
    document.rowVersion,
    IDS
  )
}

function auditCount(ctx: TestApp): number {
  const row = ctx.db.prepare('select count(*) as count from live2d_suitability_audits').get() as {
    count: number
  }
  return row.count
}

function runCount(ctx: TestApp): number {
  const row = ctx.db.prepare('select count(*) as count from agent_runs').get() as { count: number }
  return row.count
}

async function waitForAudit(
  ctx: TestApp,
  versionId: string,
  auditId: string,
  settled: (audit: Live2DAuditDto) => boolean,
  timeoutMs = 15_000
): Promise<Live2DAuditDto> {
  const started = Date.now()
  for (;;) {
    const audit = ctx.services.live2dPreparation.getAudit(versionId, auditId)
    if (settled(audit)) return audit
    if (Date.now() - started > timeoutMs) {
      throw new Error(`audit ${auditId} did not settle; last status ${audit.status}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

function waitForReady(ctx: TestApp, versionId: string, auditId: string): Promise<Live2DAuditDto> {
  return waitForAudit(
    ctx,
    versionId,
    auditId,
    (audit) => audit.status !== 'queued' && audit.status !== 'running'
  )
}

async function startScriptAudit(
  ctx: TestApp,
  seed: Live2DM0Seed,
  input: StartLive2DAuditInput,
  key: string
): Promise<{ auditId: string; agentRunId: string }> {
  return ctx.services.live2dPreparation.startAudit(seed.live2dProjectVersionId, input, key, IDS)
}

async function runScriptFixtureAudit(
  ctx: TestApp,
  subjectAssetId: string,
  target: TargetRequirements
): Promise<ScriptAuditResult> {
  const { bytes } = ctx.services.assets.openContent(subjectAssetId)
  return runScriptAudit({ assetBytes: bytes, target })
}

type InsertedRunStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'unknown_outcome'

interface RunInput {
  documentId: string
  baseHash: string
  definitionId: string
  definitionVersion: string
  subjectAssetId: string
  target: TargetRequirements
  status?: InsertedRunStatus
  output?: unknown
  errorCode?: string | null
  provider?: { connectionId: string; modelId: string } | null
}

function insertRun(ctx: TestApp, input: RunInput): string {
  const runId = newId('agentRun')
  const sessionId = newId('agentSession')
  const now = ctx.clock.now()
  const status = input.status ?? 'completed'
  ctx.db.prepare('insert into agent_sessions (id, created_at) values (?, ?)').run(sessionId, now)
  const context: Record<string, unknown> = {
    documentId: input.documentId,
    documentKind: 'preparation',
    subjectAssetId: input.subjectAssetId,
    target: input.target
  }
  ctx.db
    .prepare(
      `insert into agent_runs
       (id, session_id, parent_run_id, definition_id, definition_version, scope_kind, scope_id,
        status, input_hash, context_json, provider_connection_id, provider_model_id, idempotency_key,
        output_json, error_code, created_at, finished_at)
       values (?, ?, null, ?, ?, 'live2dDocument', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      runId,
      sessionId,
      input.definitionId,
      input.definitionVersion,
      input.documentId,
      status,
      hashCanonical({ insertedRun: runId }),
      JSON.stringify({
        input: context,
        baseHashes: { live2dDocument: input.baseHash },
        snapshotRef: null
      }),
      input.provider?.connectionId ?? null,
      input.provider?.modelId ?? null,
      `idem-${runId}`,
      input.output === undefined ? null : JSON.stringify(input.output),
      input.errorCode ?? null,
      now,
      status === 'running' ? null : now
    )
  return runId
}

function insertQueuedAudit(
  ctx: TestApp,
  input: {
    versionId: string
    agentRunId: string
    subjectAssetId: string
    inputHash: string
  }
): string {
  const auditId = newId('live2dAudit')
  ctx.db
    .prepare(
      `insert into live2d_suitability_audits
       (id, live2d_project_version_id, agent_run_id, subject_asset_id, input_hash, status, overall,
        report_json, created_at, finished_at)
       values (?, ?, ?, ?, ?, 'queued', 'incomplete', null, ?, null)`
    )
    .run(auditId, input.versionId, input.agentRunId, input.subjectAssetId, input.inputHash, ctx.clock.now())
  return auditId
}

function serviceWith(
  ctx: TestApp,
  agent: Pick<AgentHarness, 'createRun' | 'getRun'>
): Live2DPreparationService {
  return new Live2DPreparationService({
    db: ctx.db,
    clock: ctx.clock,
    audit: ctx.services.audit,
    events: ctx.eventStore,
    documents: ctx.services.live2dDocuments,
    projects: ctx.services.live2dProjects,
    assets: ctx.services.assets,
    connections: ctx.services.providerConnections,
    agent,
    runScriptAudit
  })
}

function visionObservation() {
  return {
    schemaVersion: 'live2d-vision-observation/1',
    checks: [
      { id: 'text.presence', status: 'pass', message: '画面没有文字', confidence: 0.95 },
      { id: 'identity.anchors', status: 'pass', message: '身份锚点清晰', confidence: 0.9 }
    ],
    identityAnchors: ['深蓝外套', '银色短发'],
    summary: '主体完整，可以进入分层准备。'
  }
}

describe('live2d preparation audit runs', () => {
  it('finalizes a script-only audit through the harness without touching the preparation document', async () => {
    const { ctx, seed } = await fixture()
    try {
      const subjectAssetId = await ingest(ctx, transparentSingle.bytes, 'transparent-subject.png')
      patchPreparation(ctx, seed, { subjectAssetId })
      const started = await startScriptAudit(ctx, seed, { subjectAssetId, target: TARGET }, 'audit-script-1')
      expect(isId('live2dAudit', started.auditId)).toBe(true)
      expect(isId('agentRun', started.agentRunId)).toBe(true)

      const initial = ctx.services.live2dPreparation.getAudit(seed.live2dProjectVersionId, started.auditId)
      expect(['queued', 'running']).toContain(initial.status)
      expect(initial.report).toBeNull()
      expect(initial.overall).toBe('incomplete')

      const runRow = ctx.db
        .prepare(
          `select definition_id, definition_version, scope_kind, scope_id, provider_connection_id, status
           from agent_runs where id = ?`
        )
        .get(started.agentRunId) as Record<string, unknown>
      expect(runRow).toMatchObject({
        definition_id: 'live2d.preparation.audit.script',
        definition_version: LIVE2D_PREPARATION_DEFINITION_VERSION,
        scope_kind: 'live2dDocument',
        scope_id: seed.documentIds.preparation,
        provider_connection_id: null
      })

      const persisted = preparationDocument(ctx, seed)
      expect(persisted.state).toMatchObject({
        subjectAssetId,
        auditSubjectAssetId: subjectAssetId,
        target: TARGET
      })
      // 审计启动只写主体与目标；收尾不得推进文档版本或改写内容。
      expect(ctx.services.live2dDocuments.listOperations(persisted.id)).toHaveLength(2)

      const ready = await waitForReady(ctx, seed.live2dProjectVersionId, started.auditId)
      expect(ready.status).toBe('preview_ready')
      expect(ready.overall).toBe('incomplete')
      expect(ready.finishedAt).not.toBeNull()
      expect(ready.inputHash).toMatch(/^[0-9a-f]{64}$/)
      expect(ready.report?.checks.map((check) => check.id)).toEqual([...SUITABILITY_CHECK_IDS])
      expect(
        ready.report?.checks.filter((check) => check.status === 'needs_user').map((check) => check.id)
      ).toEqual(SEMANTIC_CHECKS)
      expect(ready.report?.target).toEqual(TARGET)

      const completed = ctx.db
        .prepare('select status, output_json from agent_runs where id = ?')
        .get(started.agentRunId) as { status: string; output_json: string }
      expect(completed.status).toBe('completed')
      expect(JSON.parse(completed.output_json)).toMatchObject({
        kind: 'proposal',
        proposalSchema: LIVE2D_PREPARATION_AUDIT_PROPOSAL_SCHEMA
      })

      const after = preparationDocument(ctx, seed)
      expect(after.rowVersion).toBe(persisted.rowVersion)
      expect(after.contentHash).toBe(persisted.contentHash)
      expect(after.state.audit).toBeUndefined()
      expect(ctx.services.live2dDocuments.listOperations(after.id)).toHaveLength(2)

      const event = ctx.db
        .prepare("select payload_json from event_log where type = 'live2d.audit.ready'")
        .get() as { payload_json: string } | undefined
      expect(event).toBeDefined()
      expect(JSON.parse(event!.payload_json)).toMatchObject({
        auditId: started.auditId,
        agentRunId: started.agentRunId,
        versionId: seed.live2dProjectVersionId,
        subjectAssetId,
        status: 'preview_ready',
        overall: 'incomplete',
        checkCount: 12,
        needUserCount: SEMANTIC_CHECKS.length,
        visionFailure: null
      })
    } finally {
      await ctx.close()
    }
  })

  it('audits an explicit source even after a ready-art upload pinned another subject', async () => {
    const { ctx, seed } = await fixture()
    try {
      const initial = preparationDocument(ctx, seed)
      const prepared = ctx.services.live2dDocuments.patch(
        initial.id,
        { state: { ...initial.state, target: TARGET } },
        initial.rowVersion,
        IDS
      )
      const uploaded = await ctx.services.live2dReadyArt.uploadReadyArt(
        prepared.id,
        { bytes: transparentSingle.bytes, mediaType: 'image/png', originalName: 'ready-art.png' },
        prepared.rowVersion,
        'pin-upload',
        IDS
      )
      await waitForReady(ctx, seed.live2dProjectVersionId, uploaded.auditId)
      expect(preparationDocument(ctx, seed).state.auditSubjectAssetId).toBe(uploaded.assetId)

      const sourceAssetId = seed.primaryArtworkAssetId
      const started = await startScriptAudit(
        ctx,
        seed,
        { subjectAssetId: sourceAssetId, target: TARGET },
        'pin-source-audit'
      )
      const ready = await waitForReady(ctx, seed.live2dProjectVersionId, started.auditId)
      expect(ready.status).toBe('preview_ready')
      expect(ready.subjectAssetId).toBe(sourceAssetId)
      const resolution = ready.report?.checks.find((check) => check.id === 'resolution.min')
      expect(resolution?.message).toContain('320x480')
      expect(resolution?.message).not.toContain('1024x1024')
      expect(preparationDocument(ctx, seed).state.auditSubjectAssetId).toBe(sourceAssetId)
    } finally {
      await ctx.close()
    }
  })

  it('requires explicit vision consent and a vision-capable provider before creating anything', async () => {
    const { ctx, seed } = await fixture()
    try {
      const subjectAssetId = seed.primaryArtworkAssetId
      const vision = { connectionId: newId('providerConnection'), modelId: 'vision-1' }
      const missingConsent = await rejectionOf(
        () =>
          startScriptAudit(
            ctx,
            seed,
            { subjectAssetId, target: TARGET, vision: { ...vision, consentToken: '  ' } },
            'audit-consent'
          ) as Promise<unknown>
      )
      expect(missingConsent.code).toBe('LIVE2D_AUDIT_CONSENT_REQUIRED')
      expect(missingConsent.details).toEqual({ projectVersionId: seed.live2dProjectVersionId })

      const unknownProvider = await rejectionOf(
        () =>
          startScriptAudit(
            ctx,
            seed,
            { subjectAssetId, target: TARGET, vision: { ...vision, consentToken: 'consent-1' } },
            'audit-provider-missing'
          ) as Promise<unknown>
      )
      expect(unknownProvider.code).toBe('LIVE2D_AUDIT_PROVIDER_UNAVAILABLE')
      expect(unknownProvider.details).toEqual({
        connectionId: vision.connectionId,
        reason: 'RESOURCE_NOT_FOUND'
      })

      const textOnly = ctx.services.providerConnections.create(
        {
          label: 'Text chat',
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
      const noVisionModel = await rejectionOf(
        () =>
          startScriptAudit(
            ctx,
            seed,
            {
              subjectAssetId,
              target: TARGET,
              vision: { connectionId: textOnly.id, modelId: 'mock-chat', consentToken: 'consent-1' }
            },
            'audit-provider-no-vision'
          ) as Promise<unknown>
      )
      expect(noVisionModel.code).toBe('LIVE2D_AUDIT_PROVIDER_UNAVAILABLE')
      expect(noVisionModel.details).toEqual({
        connectionId: textOnly.id,
        reason: 'PROVIDER_MODEL_NOT_AVAILABLE'
      })

      expect(auditCount(ctx)).toBe(0)
      expect(runCount(ctx)).toBe(0)
    } finally {
      await ctx.close()
    }
  })

  it('persists immutable, idempotent decisions over the checks open for a decision', async () => {
    const { ctx, seed } = await fixture()
    try {
      const subjectAssetId = await ingest(ctx, transparentSingle.bytes, 'decisions-subject.png')
      patchPreparation(ctx, seed, { subjectAssetId })
      const started = await startScriptAudit(ctx, seed, { subjectAssetId, target: TARGET }, 'audit-decisions')
      await waitForReady(ctx, seed.live2dProjectVersionId, started.auditId)

      const passed = thrownError(() =>
        ctx.services.live2dPreparation.decide(
          seed.live2dProjectVersionId,
          started.auditId,
          { decision: 'accept_risk', checkIds: ['canvas.bounds'], reason: '误放通过项' },
          IDS
        )
      )
      expect(passed.code).toBe('REQUEST_INVALID')

      const wrongType = thrownError(() =>
        ctx.services.live2dPreparation.decide(
          seed.live2dProjectVersionId,
          started.auditId,
          { decision: 'acknowledge_warnings', checkIds: ['pose.occlusion'], reason: '类型不匹配' },
          IDS
        )
      )
      expect(wrongType.code).toBe('REQUEST_INVALID')
      expect(String(wrongType.details.reason)).toContain('acknowledge_warnings')
      expect(String(wrongType.details.reason).length).toBeLessThanOrEqual(200)

      const risk = {
        decision: 'accept_risk' as const,
        checkIds: ['identity.anchors', 'pose.occlusion'] as const,
        reason: '接受语义检查的未知风险'
      }
      const first = ctx.services.live2dPreparation.decide(
        seed.live2dProjectVersionId,
        started.auditId,
        { ...risk, checkIds: [...risk.checkIds] },
        IDS
      )
      expect(first.decisions).toHaveLength(1)
      expect(first.decisions[0]).toMatchObject({
        decision: 'accept_risk',
        checkIds: ['identity.anchors', 'pose.occlusion'],
        reason: '接受语义检查的未知风险'
      })

      const replay = ctx.services.live2dPreparation.decide(
        seed.live2dProjectVersionId,
        started.auditId,
        { ...risk, checkIds: [...risk.checkIds] },
        IDS
      )
      expect(replay.decisions).toEqual(first.decisions)
      const decisionRows = ctx.db
        .prepare('select count(*) as count from live2d_audit_decisions where audit_id = ?')
        .get(started.auditId) as { count: number }
      expect(decisionRows.count).toBe(2)

      expect(() =>
        ctx.db
          .prepare('update live2d_audit_decisions set reason = ? where audit_id = ?')
          .run('改写决策', started.auditId)
      ).toThrow(/IMMUTABLE/)
      expect(() =>
        ctx.db.prepare('delete from live2d_audit_decisions where audit_id = ?').run(started.auditId)
      ).toThrow(/IMMUTABLE/)

      const audit = ctx.services.live2dPreparation.getAudit(seed.live2dProjectVersionId, started.auditId)
      expect(audit.decisions).toEqual(first.decisions)
    } finally {
      await ctx.close()
    }
  })

  it('marks an audit stale when the target changes and keeps it pinned to its own subject', async () => {
    const { ctx, seed } = await fixture()
    try {
      const subjectAssetId = await ingest(ctx, transparentSingle.bytes, 'stale-subject.png')
      patchPreparation(ctx, seed, { subjectAssetId })
      const started = await startScriptAudit(ctx, seed, { subjectAssetId, target: TARGET }, 'audit-stale')
      const ready = await waitForReady(ctx, seed.live2dProjectVersionId, started.auditId)
      expect(ready.status).toBe('preview_ready')
      expect(ready.report).not.toBeNull()

      const changed = patchPreparation(ctx, seed, { target: { ...TARGET, bodyRange: 'bust' } })
      const stale = thrownError(() =>
        ctx.services.live2dPreparation.markReady(
          seed.live2dProjectVersionId,
          changed.rowVersion,
          started.auditId,
          IDS
        )
      )
      expect(stale.code).toBe('LIVE2D_AUDIT_STALE')
      expect(stale.details).toMatchObject({ auditId: started.auditId })
      expect(String(stale.details.inputHash)).toMatch(/^[0-9a-f]{64}$/)
      expect(String(stale.details.currentInputHash)).toMatch(/^[0-9a-f]{64}$/)

      const staleAudit = ctx.services.live2dPreparation.getAudit(seed.live2dProjectVersionId, started.auditId)
      expect(staleAudit.status).toBe('stale')
      expect(staleAudit.report).not.toBeNull()

      const replacement = await ingest(ctx, twoSubjects.bytes, 'replacement-subject.png')
      const second = await startScriptAudit(
        ctx,
        seed,
        { subjectAssetId, target: { ...TARGET, bodyRange: 'bust' } },
        'audit-pinned-asset'
      )
      await waitForReady(ctx, seed.live2dProjectVersionId, second.auditId)
      patchPreparation(ctx, seed, { subjectAssetId: replacement })
      // 显式主体变化不改变审计行指向的图；它仍然是关于原主体的有效报告。
      expect(
        ctx.services.live2dPreparation.getAudit(seed.live2dProjectVersionId, second.auditId).status
      ).toBe('preview_ready')
      const document = preparationDocument(ctx, seed)
      const blocked = thrownError(() =>
        ctx.services.live2dPreparation.markReady(
          seed.live2dProjectVersionId,
          document.rowVersion,
          second.auditId,
          IDS
        )
      )
      // 审计没有因显式主体变化而失效；完成仍被未决策的语义检查拦住。
      expect(blocked.code).toBe('LIVE2D_AUDIT_INCOMPLETE')
    } finally {
      await ctx.close()
    }
  })

  it('reconciles a completed script run whose audit row never stored a report', async () => {
    const { ctx, seed } = await fixture()
    try {
      const subjectAssetId = seed.primaryArtworkAssetId
      patchPreparation(ctx, seed, { subjectAssetId, target: TARGET })
      const document = preparationDocument(ctx, seed)
      const script = await runScriptFixtureAudit(ctx, subjectAssetId, TARGET)
      const asset = ctx.services.assets.getAsset(subjectAssetId)
      const inputHash = hashCanonical({
        subjectAssetId,
        subjectSha256: asset.sha256,
        target: TARGET,
        vision: null
      })
      const runId = insertRun(ctx, {
        documentId: document.id,
        baseHash: document.contentHash,
        definitionId: 'live2d.preparation.audit.script',
        definitionVersion: LIVE2D_PREPARATION_DEFINITION_VERSION,
        subjectAssetId,
        target: TARGET,
        output: {
          kind: 'proposal',
          proposalSchema: LIVE2D_PREPARATION_AUDIT_PROPOSAL_SCHEMA,
          proposalHash: hashCanonical(toScriptAuditToolResult(script)),
          payload: toScriptAuditToolResult(script)
        }
      })
      const auditId = insertQueuedAudit(ctx, {
        versionId: seed.live2dProjectVersionId,
        agentRunId: runId,
        subjectAssetId,
        inputHash
      })

      await ctx.services.live2dPreparation.reconcile()

      const audit = ctx.services.live2dPreparation.getAudit(seed.live2dProjectVersionId, auditId)
      expect(audit.status).toBe('preview_ready')
      expect(audit.agentRunId).toBe(runId)
      expect(audit.report?.checks).toHaveLength(12)
      expect(audit.overall).toBe(audit.report?.overall)
      expect(preparationDocument(ctx, seed).state.audit).toBeUndefined()
    } finally {
      await ctx.close()
    }
  })

  it('reconciles a completed vision run by merging the observation with a fresh script audit', async () => {
    const { ctx, seed } = await fixture()
    try {
      const subjectAssetId = await ingest(ctx, transparentSingle.bytes, 'vision-subject.png')
      patchPreparation(ctx, seed, { subjectAssetId, target: TARGET })
      const document = preparationDocument(ctx, seed)
      const asset = ctx.services.assets.getAsset(subjectAssetId)
      const provider = { connectionId: newId('providerConnection'), modelId: 'vision-model' }
      const inputHash = hashCanonical({
        subjectAssetId,
        subjectSha256: asset.sha256,
        target: TARGET,
        vision: provider
      })
      const payload = visionObservation()
      const runId = insertRun(ctx, {
        documentId: document.id,
        baseHash: document.contentHash,
        definitionId: LIVE2D_PREPARATION_AUDIT_MODEL_ID,
        definitionVersion: LIVE2D_PREPARATION_DEFINITION_VERSION,
        subjectAssetId,
        target: TARGET,
        provider,
        output: {
          kind: 'proposal',
          proposalSchema: LIVE2D_PREPARATION_AUDIT_PROPOSAL_SCHEMA,
          proposalHash: hashCanonical(payload),
          payload
        }
      })
      const auditId = insertQueuedAudit(ctx, {
        versionId: seed.live2dProjectVersionId,
        agentRunId: runId,
        subjectAssetId,
        inputHash
      })

      await ctx.services.live2dPreparation.reconcile()

      const audit = ctx.services.live2dPreparation.getAudit(seed.live2dProjectVersionId, auditId)
      expect(audit.status).toBe('preview_ready')
      expect(preparationDocument(ctx, seed).state.audit).toBeUndefined()
      const checks = new Map(audit.report?.checks.map((check) => [check.id, check]) ?? [])
      expect(checks.get('text.presence')).toMatchObject({ status: 'pass' })
      expect(checks.get('identity.anchors')).toMatchObject({ status: 'pass' })
      expect(checks.get('canvas.bounds')).toMatchObject({ status: 'pass' })
      expect(checks.get('pose.occlusion')).toMatchObject({ status: 'needs_user' })
      expect(audit.overall).toBe('incomplete')
    } finally {
      await ctx.close()
    }
  })

  it('rejects a reused idempotency key before mutating the preparation document', async () => {
    const { ctx, seed } = await fixture()
    try {
      const subjectAssetId = await ingest(ctx, transparentSingle.bytes, 'replay-subject.png')
      patchPreparation(ctx, seed, { subjectAssetId })
      const first = await startScriptAudit(ctx, seed, { subjectAssetId, target: TARGET }, 'audit-replay')
      await waitForReady(ctx, seed.live2dProjectVersionId, first.auditId)
      const before = preparationDocument(ctx, seed)
      expect(before.state.target).toEqual(TARGET)

      const replay = await startScriptAudit(ctx, seed, { subjectAssetId, target: TARGET }, 'audit-replay')
      expect(replay).toEqual(first)
      expect(preparationDocument(ctx, seed).rowVersion).toBe(before.rowVersion)

      const reused = await rejectionOf(() =>
        startScriptAudit(
          ctx,
          seed,
          { subjectAssetId, target: { ...TARGET, bodyRange: 'bust' } },
          'audit-replay'
        )
      )
      expect(reused.code).toBe('IDEMPOTENCY_KEY_REUSED')
      expect(reused.details).toEqual({ scope: 'live2dAudit' })
      const after = preparationDocument(ctx, seed)
      expect(after.rowVersion).toBe(before.rowVersion)
      expect(after.state.target).toEqual(TARGET)
      expect(auditCount(ctx)).toBe(1)
    } finally {
      await ctx.close()
    }
  })

  it('finalizes non-completed terminal runs as failed with a failed pointer and reason', async () => {
    const { ctx, seed } = await fixture()
    try {
      const subjectAssetId = seed.primaryArtworkAssetId
      patchPreparation(ctx, seed, { subjectAssetId, target: TARGET })
      const document = preparationDocument(ctx, seed)
      const asset = ctx.services.assets.getAsset(subjectAssetId)
      const inputHash = hashCanonical({
        subjectAssetId,
        subjectSha256: asset.sha256,
        target: TARGET,
        vision: null
      })
      const cases = [
        { status: 'failed' as const, errorCode: 'PROVIDER_TIMEOUT' },
        { status: 'cancelled' as const, errorCode: null },
        { status: 'unknown_outcome' as const, errorCode: null }
      ]
      for (const entry of cases) {
        const runId = insertRun(ctx, {
          documentId: document.id,
          baseHash: document.contentHash,
          definitionId: 'live2d.preparation.audit.script',
          definitionVersion: LIVE2D_PREPARATION_DEFINITION_VERSION,
          subjectAssetId,
          target: TARGET,
          status: entry.status,
          errorCode: entry.errorCode
        })
        const auditId = insertQueuedAudit(ctx, {
          versionId: seed.live2dProjectVersionId,
          agentRunId: runId,
          subjectAssetId,
          inputHash
        })
        await ctx.services.live2dPreparation.reconcile()
        const audit = ctx.services.live2dPreparation.getAudit(seed.live2dProjectVersionId, auditId)
        expect(audit.status).toBe('failed')
        expect(audit.overall).toBe('incomplete')
        expect(audit.report).toBeNull()
        expect(audit.finishedAt).not.toBeNull()
        expect(preparationDocument(ctx, seed).state.audit).toBeUndefined()
      }
      const failedEvents = ctx.db
        .prepare("select payload_json from event_log where type = 'live2d.audit.failed' order by seq asc")
        .all() as Array<{ payload_json: string }>
      expect(failedEvents).toHaveLength(3)
      expect(failedEvents.map((event) => JSON.parse(event.payload_json).reason)).toEqual([
        'PROVIDER_TIMEOUT',
        'cancelled',
        'unknown_outcome'
      ])
      const readyEvents = ctx.db
        .prepare("select count(*) as count from event_log where type = 'live2d.audit.ready'")
        .get() as { count: number }
      expect(readyEvents.count).toBe(0)
    } finally {
      await ctx.close()
    }
  })

  it('fails an audit whose agent run is missing', async () => {
    const { ctx, seed } = await fixture()
    try {
      const subjectAssetId = seed.primaryArtworkAssetId
      patchPreparation(ctx, seed, { subjectAssetId, target: TARGET })
      const document = preparationDocument(ctx, seed)
      const asset = ctx.services.assets.getAsset(subjectAssetId)
      const inputHash = hashCanonical({
        subjectAssetId,
        subjectSha256: asset.sha256,
        target: TARGET,
        vision: null
      })
      const runId = insertRun(ctx, {
        documentId: document.id,
        baseHash: document.contentHash,
        definitionId: 'live2d.preparation.audit.script',
        definitionVersion: LIVE2D_PREPARATION_DEFINITION_VERSION,
        subjectAssetId,
        target: TARGET,
        status: 'running'
      })
      const auditId = insertQueuedAudit(ctx, {
        versionId: seed.live2dProjectVersionId,
        agentRunId: runId,
        subjectAssetId,
        inputHash
      })
      const orphaned = serviceWith(ctx, {
        async createRun() {
          throw new Error('unexpected agent run')
        },
        async getRun() {
          return null
        }
      })
      await orphaned.reconcile()

      const audit = orphaned.getAudit(seed.live2dProjectVersionId, auditId)
      expect(audit.status).toBe('failed')
      expect(preparationDocument(ctx, seed).state.audit).toBeUndefined()
      const event = ctx.db
        .prepare("select payload_json from event_log where type = 'live2d.audit.failed'")
        .get() as { payload_json: string }
      expect(JSON.parse(event.payload_json)).toMatchObject({ reason: 'AGENT_RUN_NOT_FOUND' })
    } finally {
      await ctx.close()
    }
  })

  it('resumes polling a non-terminal run discovered during reconcile', async () => {
    const { ctx, seed } = await fixture()
    try {
      const subjectAssetId = seed.primaryArtworkAssetId
      patchPreparation(ctx, seed, { subjectAssetId, target: TARGET })
      const document = preparationDocument(ctx, seed)
      const asset = ctx.services.assets.getAsset(subjectAssetId)
      const inputHash = hashCanonical({
        subjectAssetId,
        subjectSha256: asset.sha256,
        target: TARGET,
        vision: null
      })
      const runId = insertRun(ctx, {
        documentId: document.id,
        baseHash: document.contentHash,
        definitionId: 'live2d.preparation.audit.script',
        definitionVersion: LIVE2D_PREPARATION_DEFINITION_VERSION,
        subjectAssetId,
        target: TARGET,
        status: 'running'
      })
      const auditId = insertQueuedAudit(ctx, {
        versionId: seed.live2dProjectVersionId,
        agentRunId: runId,
        subjectAssetId,
        inputHash
      })
      const script = await runScriptFixtureAudit(ctx, subjectAssetId, TARGET)
      const output = {
        kind: 'proposal',
        proposalSchema: LIVE2D_PREPARATION_AUDIT_PROPOSAL_SCHEMA,
        proposalHash: hashCanonical(toScriptAuditToolResult(script)),
        payload: toScriptAuditToolResult(script)
      }

      await ctx.services.live2dPreparation.reconcile()
      expect(ctx.services.live2dPreparation.getAudit(seed.live2dProjectVersionId, auditId).status).toBe(
        'running'
      )
      ctx.db
        .prepare("update agent_runs set status = 'completed', output_json = ?, finished_at = ? where id = ?")
        .run(JSON.stringify(output), ctx.clock.now(), runId)

      const audit = await waitForReady(ctx, seed.live2dProjectVersionId, auditId)
      expect(audit.status).toBe('preview_ready')
      expect(audit.report?.checks).toHaveLength(12)
      expect(preparationDocument(ctx, seed).state.audit).toBeUndefined()
    } finally {
      await ctx.close()
    }
  })

  it('settles a drifted completed run as stale and emits the stale event', async () => {
    const { ctx, seed } = await fixture()
    try {
      const subjectAssetId = seed.primaryArtworkAssetId
      patchPreparation(ctx, seed, { subjectAssetId, target: TARGET })
      const document = preparationDocument(ctx, seed)
      const script = await runScriptFixtureAudit(ctx, subjectAssetId, TARGET)
      const asset = ctx.services.assets.getAsset(subjectAssetId)
      const inputHash = hashCanonical({
        subjectAssetId,
        subjectSha256: asset.sha256,
        target: { ...TARGET, bodyRange: 'bust' },
        vision: null
      })
      const runId = insertRun(ctx, {
        documentId: document.id,
        baseHash: document.contentHash,
        definitionId: 'live2d.preparation.audit.script',
        definitionVersion: LIVE2D_PREPARATION_DEFINITION_VERSION,
        subjectAssetId,
        target: TARGET,
        output: {
          kind: 'proposal',
          proposalSchema: LIVE2D_PREPARATION_AUDIT_PROPOSAL_SCHEMA,
          proposalHash: hashCanonical(toScriptAuditToolResult(script)),
          payload: toScriptAuditToolResult(script)
        }
      })
      const auditId = insertQueuedAudit(ctx, {
        versionId: seed.live2dProjectVersionId,
        agentRunId: runId,
        subjectAssetId,
        inputHash
      })

      await ctx.services.live2dPreparation.reconcile()

      const audit = ctx.services.live2dPreparation.getAudit(seed.live2dProjectVersionId, auditId)
      expect(audit.status).toBe('stale')
      expect(audit.report).not.toBeNull()
      expect(preparationDocument(ctx, seed).state.audit).toBeUndefined()
      const event = ctx.db
        .prepare("select payload_json from event_log where type = 'live2d.audit.stale'")
        .get() as { payload_json: string }
      expect(JSON.parse(event.payload_json)).toMatchObject({
        auditId,
        status: 'stale',
        overall: audit.overall
      })
    } finally {
      await ctx.close()
    }
  })

  it('starts a vision audit through a vision-capable mock provider', async () => {
    const { ctx, seed } = await fixture()
    try {
      const subjectAssetId = await ingest(ctx, transparentSingle.bytes, 'vision-start-subject.png')
      // 文档的显式主体保持来源立绘；审计主体来自本次运行，投影必须采样后者。
      patchPreparation(ctx, seed, {
        subjectAssetId: seed.primaryArtworkAssetId,
        layerReadyArtAssetId: subjectAssetId
      })
      const connection = ctx.services.providerConnections.create(
        {
          label: 'Vision chat',
          kind: 'chat',
          adapter: 'mock',
          enabled: true,
          capabilities: {
            schemaVersion: 'provider-capabilities/1',
            chat: { maxImages: 6, maxPromptChars: 20_000, supportsVision: true }
          }
        },
        IDS
      )
      const started = await startScriptAudit(
        ctx,
        seed,
        {
          subjectAssetId,
          target: TARGET,
          vision: { connectionId: connection.id, modelId: 'mock-chat', consentToken: 'consent-1' }
        },
        'audit-vision-start'
      )
      const initial = ctx.services.live2dPreparation.getAudit(seed.live2dProjectVersionId, started.auditId)
      expect(['queued', 'running']).toContain(initial.status)
      const runRow = ctx.db
        .prepare(
          'select definition_id, provider_connection_id, provider_model_id from agent_runs where id = ?'
        )
        .get(started.agentRunId) as Record<string, unknown>
      expect(runRow).toMatchObject({
        definition_id: LIVE2D_PREPARATION_AUDIT_MODEL_ID,
        provider_connection_id: connection.id,
        provider_model_id: 'mock-chat'
      })
      const startedAudit = ctx.db
        .prepare("select metadata_json from audit_events where action = 'live2d_audit.started'")
        .get() as { metadata_json: string }
      expect(JSON.parse(startedAudit.metadata_json)).toMatchObject({
        visionConsent: true,
        visionConnectionId: connection.id,
        visionModelId: 'mock-chat'
      })
      expect(preparationDocument(ctx, seed).state).toMatchObject({
        subjectAssetId: seed.primaryArtworkAssetId,
        auditSubjectAssetId: subjectAssetId,
        target: TARGET
      })

      const run = await ctx.services.agent.harness.getRun(started.agentRunId)
      expect(run).not.toBeNull()
      const domain = createLive2DHostDomain({ documents: ctx.services.live2dDocuments })
      const resolved = await domain.resolveSnapshot(
        seed.documentIds.preparation,
        run!.context as Record<string, unknown>
      )
      expect(resolved.snapshot).toMatchObject({ subjectAssetId })
      const sections = live2dPreparationAuditModelDefinition.projection!.project({
        snapshot: resolved.snapshot,
        steers: [],
        injected: []
      })
      const sampled = sections.filter((section) => section.kind === 'sampled')
      expect(sampled).toHaveLength(1)
      expect(sampled[0]?.media).toEqual([{ assetId: subjectAssetId, mimeType: 'image/png' }])

      const settled = await waitForReady(ctx, seed.live2dProjectVersionId, started.auditId)
      expect(settled.status).toBe('preview_ready')
      expect(settled.overall).toBe('incomplete')
      // 模拟视觉只对无法从单张图证明的遮挡关系返回 needs_user，其余语义检查带证据通过。
      expect(settled.report?.checks.find((check) => check.id === 'pose.occlusion')?.status).toBe('needs_user')
      expect(
        settled.report?.checks
          .filter((check) => SEMANTIC_CHECKS.includes(check.id) && check.id !== 'pose.occlusion')
          .every((check) => check.status !== 'needs_user')
      ).toBe(true)
      const event = ctx.db
        .prepare("select payload_json from event_log where type = 'live2d.audit.ready'")
        .get() as { payload_json: string }
      expect(JSON.parse(event.payload_json).visionFailure).toBeNull()
      expect(preparationDocument(ctx, seed).state.audit).toBeUndefined()
      const failedEvents = ctx.db
        .prepare("select count(*) as count from event_log where type = 'live2d.audit.failed'")
        .get() as { count: number }
      expect(failedEvents.count).toBe(0)
    } finally {
      await ctx.close()
    }
  })

  it('degrades a failed vision run to a deterministic preview that still accepts decisions', async () => {
    const { ctx, seed } = await fixture()
    try {
      const subjectAssetId = await ingest(ctx, transparentSingle.bytes, 'vision-failed-subject.png')
      patchPreparation(ctx, seed, { subjectAssetId, target: TARGET })
      const document = preparationDocument(ctx, seed)
      const asset = ctx.services.assets.getAsset(subjectAssetId)
      const provider = { connectionId: newId('providerConnection'), modelId: 'vision-model' }
      const inputHash = hashCanonical({
        subjectAssetId,
        subjectSha256: asset.sha256,
        target: TARGET,
        vision: provider
      })
      const runId = insertRun(ctx, {
        documentId: document.id,
        baseHash: document.contentHash,
        definitionId: LIVE2D_PREPARATION_AUDIT_MODEL_ID,
        definitionVersion: LIVE2D_PREPARATION_DEFINITION_VERSION,
        subjectAssetId,
        target: TARGET,
        status: 'failed',
        errorCode: 'PROVIDER_TIMEOUT',
        provider
      })
      const auditId = insertQueuedAudit(ctx, {
        versionId: seed.live2dProjectVersionId,
        agentRunId: runId,
        subjectAssetId,
        inputHash
      })

      await ctx.services.live2dPreparation.reconcile()

      const audit = ctx.services.live2dPreparation.getAudit(seed.live2dProjectVersionId, auditId)
      expect(audit.status).toBe('preview_ready')
      expect(audit.overall).toBe('incomplete')
      expect(audit.report?.checks.filter((check) => check.status === 'needs_user')).toHaveLength(
        SEMANTIC_CHECKS.length
      )
      const event = ctx.db
        .prepare("select payload_json from event_log where type = 'live2d.audit.ready'")
        .get() as { payload_json: string }
      expect(JSON.parse(event.payload_json)).toMatchObject({
        auditId,
        visionFailure: 'PROVIDER_TIMEOUT'
      })

      // 语义检查都是 needs_user，用户接受风险后仍可完成准备（这里只验证决策入口可用）。
      const decided = ctx.services.live2dPreparation.decide(
        seed.live2dProjectVersionId,
        auditId,
        {
          decision: 'accept_risk',
          checkIds: [...SEMANTIC_CHECKS] as SuitabilityCheckId[],
          reason: '接受视觉失败风险'
        },
        IDS
      )
      expect(decided.decisions).toHaveLength(1)
    } finally {
      await ctx.close()
    }
  })

  it('lists newest first and rejects audits reached through another project version', async () => {
    const { ctx, seed } = await fixture()
    try {
      const subjectAssetId = await ingest(ctx, transparentSingle.bytes, 'list-subject.png')
      patchPreparation(ctx, seed, { subjectAssetId })
      const first = await startScriptAudit(ctx, seed, { subjectAssetId, target: TARGET }, 'audit-list-1')
      await waitForReady(ctx, seed.live2dProjectVersionId, first.auditId)
      const second = await startScriptAudit(ctx, seed, { subjectAssetId, target: TARGET }, 'audit-list-2')
      await waitForReady(ctx, seed.live2dProjectVersionId, second.auditId)

      const list = ctx.services.live2dPreparation.listAudits(seed.live2dProjectVersionId)
      expect(list.map((audit) => audit.id)).toEqual([second.auditId, first.auditId])
      expect(list[0]?.report).not.toBeNull()
      expect(list[1]?.report).not.toBeNull()

      const otherProject = ctx.services.live2dProjects.createProject(seed.secondaryProjectId, {}, IDS)
      const otherVersionId = otherProject.activeVersionId!
      const crossVersion = thrownError(() =>
        ctx.services.live2dPreparation.getAudit(otherVersionId, first.auditId)
      )
      expect(crossVersion.code).toBe('RESOURCE_NOT_FOUND')
      expect(ctx.services.live2dPreparation.listAudits(otherVersionId)).toEqual([])
    } finally {
      await ctx.close()
    }
  })
})

describe('live2d preparation audit errors', () => {
  it('returns stable problem codes through the HTTP error boundary', async () => {
    const { ctx, seed } = await fixture()
    try {
      const subjectAssetId = seed.primaryArtworkAssetId
      const response = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/live2d-project-versions/${seed.live2dProjectVersionId}/preparation/audits`,
        headers: { ...ctx.auth, 'idempotency-key': 'audit-route-consent' },
        payload: {
          subjectAssetId,
          target: TARGET,
          vision: { connectionId: newId('providerConnection'), modelId: 'vision-1', consentToken: 'ok' }
        }
      })
      expect(response.statusCode).toBe(503)
      expect(response.json<ProblemJson>().error).toMatchObject({
        code: 'LIVE2D_AUDIT_PROVIDER_UNAVAILABLE'
      })
    } finally {
      await ctx.close()
    }
  })
})
