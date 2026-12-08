import { describe, expect, it } from 'vitest'
import {
  SUITABILITY_CHECK_IDS,
  type Live2DAuditDto,
  type SuitabilityCheckId,
  type TargetRequirements
} from '@agent2live/contracts'
import { AppError } from '../../../src/platform/errors'
import { Live2DPreparationService } from '../../../src/domains/live2d/preparation/audit-service'
import { runScriptAudit } from '../../../src/domains/live2d/preparation/audit-script'
import type { Live2DProjectService } from '../../../src/domains/live2d/projects'
import type { RequestIds } from '../../../src/platform/services/request-ids'
import { createTestApp, type TestApp } from '../../helpers/app'
import { transparentSingle, twoSubjects } from '../../helpers/live2d-preparation-fixtures'
import { seedLive2DM0, type Live2DM0Seed } from '../../helpers/seed-live2d-m0'

const IDS: RequestIds = { requestId: 'live2d-preparation-test', traceId: 'live2d-preparation-test' }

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

async function startAudit(
  ctx: TestApp,
  seed: Live2DM0Seed,
  subjectAssetId: string,
  key: string
): Promise<{ auditId: string; agentRunId: string }> {
  return ctx.services.live2dPreparation.startAudit(
    seed.live2dProjectVersionId,
    { subjectAssetId, target: TARGET },
    key,
    IDS
  )
}

async function waitForReady(
  ctx: TestApp,
  versionId: string,
  auditId: string,
  timeoutMs = 15_000
): Promise<Live2DAuditDto> {
  const started = Date.now()
  for (;;) {
    const audit = ctx.services.live2dPreparation.getAudit(versionId, auditId)
    if (audit.status !== 'queued' && audit.status !== 'running') return audit
    if (Date.now() - started > timeoutMs) {
      throw new Error(`audit ${auditId} did not settle; last status ${audit.status}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

function checksWithStatus(audit: Live2DAuditDto, statuses: readonly string[]): SuitabilityCheckId[] {
  return (audit.report?.checks ?? [])
    .filter((check) => statuses.includes(check.status))
    .map((check) => check.id)
}

function ordered(ids: readonly SuitabilityCheckId[]): SuitabilityCheckId[] {
  return SUITABILITY_CHECK_IDS.filter((id) => ids.includes(id))
}

function decideAll(
  ctx: TestApp,
  seed: Live2DM0Seed,
  auditId: string,
  decision: 'accept_risk' | 'acknowledge_warnings',
  checkIds: readonly SuitabilityCheckId[]
): Live2DAuditDto {
  return ctx.services.live2dPreparation.decide(
    seed.live2dProjectVersionId,
    auditId,
    { decision, checkIds: [...checkIds], reason: '确认接受该项检查风险' },
    IDS
  )
}

describe('live2d preparation completion', () => {
  it('requires a decision for every open check before writing ready and moving to layers', async () => {
    const { ctx, seed } = await fixture()
    try {
      const subjectAssetId = seed.primaryArtworkAssetId
      const started = await startAudit(ctx, seed, subjectAssetId, 'prep-ready-1')
      const audit = await waitForReady(ctx, seed.live2dProjectVersionId, started.auditId)
      expect(audit.status).toBe('preview_ready')
      expect(audit.overall).toBe('blocker')

      const blockers = checksWithStatus(audit, ['blocker'])
      const warnings = checksWithStatus(audit, ['warning'])
      const needsUser = checksWithStatus(audit, ['needs_user'])
      expect(blockers.length).toBeGreaterThan(0)
      expect(warnings.length).toBeGreaterThan(0)
      expect(needsUser.length).toBeGreaterThan(0)

      const document = preparationDocument(ctx, seed)
      const pending = thrownError(() =>
        ctx.services.live2dPreparation.markReady(
          seed.live2dProjectVersionId,
          document.rowVersion,
          started.auditId,
          IDS
        )
      )
      expect(pending.code).toBe('LIVE2D_AUDIT_INCOMPLETE')
      expect(pending.details).toEqual({
        auditId: started.auditId,
        pendingCheckIds: ordered([...blockers, ...warnings, ...needsUser])
      })

      decideAll(ctx, seed, started.auditId, 'accept_risk', blockers)
      const warningsOnly = thrownError(() =>
        ctx.services.live2dPreparation.markReady(
          seed.live2dProjectVersionId,
          document.rowVersion,
          started.auditId,
          IDS
        )
      )
      expect(warningsOnly.code).toBe('LIVE2D_AUDIT_INCOMPLETE')
      expect(warningsOnly.details).toEqual({
        auditId: started.auditId,
        pendingCheckIds: ordered([...warnings, ...needsUser])
      })

      decideAll(ctx, seed, started.auditId, 'acknowledge_warnings', warnings)
      decideAll(ctx, seed, started.auditId, 'accept_risk', needsUser)

      // 来源立绘审计缺少分层用立绘，用户显式选择直接使用来源立绘后才能完成准备。
      const direct = patchPreparation(ctx, seed, { useSourceDirectly: true })
      const operationsBefore = ctx.services.live2dDocuments.listOperations(direct.id).length
      const conflict = thrownError(() =>
        ctx.services.live2dPreparation.markReady(
          seed.live2dProjectVersionId,
          direct.rowVersion - 1,
          started.auditId,
          IDS
        )
      )
      expect(conflict.code).toBe('ROW_VERSION_CONFLICT')

      const ready = ctx.services.live2dPreparation.markReady(
        seed.live2dProjectVersionId,
        direct.rowVersion,
        started.auditId,
        IDS
      )
      expect(ready.state).toMatchObject({ ready: true, auditId: started.auditId })
      expect(ready.rowVersion).toBe(direct.rowVersion + 1)
      const operationsAfter = ctx.services.live2dDocuments.listOperations(ready.id)
      expect(operationsAfter).toHaveLength(operationsBefore + 1)
      expect(operationsAfter.at(-1)?.source).toBe('manual')
      expect(ctx.services.live2dProjects.getVersion(seed.live2dProjectVersionId).stage).toBe('layers')

      const event = ctx.db
        .prepare("select payload_json from event_log where type = 'live2d.preparation.ready'")
        .get() as { payload_json: string } | undefined
      expect(event).toBeDefined()
      expect(JSON.parse(event!.payload_json)).toMatchObject({
        auditId: started.auditId,
        versionId: seed.live2dProjectVersionId,
        documentId: document.id,
        overall: 'blocker',
        decisionCount: blockers.length + warnings.length + needsUser.length
      })
      expect(
        ctx.services.live2dPreparation.getAudit(seed.live2dProjectVersionId, started.auditId).status
      ).toBe('preview_ready')
    } finally {
      await ctx.close()
    }
  })

  it('binds completion to the audited ready art unless source-direct is explicit', async () => {
    const { ctx, seed } = await fixture()
    try {
      const subjectAssetId = seed.primaryArtworkAssetId
      const started = await startAudit(ctx, seed, subjectAssetId, 'prep-layer-ready-1')
      const audit = await waitForReady(ctx, seed.live2dProjectVersionId, started.auditId)
      decideAll(ctx, seed, started.auditId, 'accept_risk', checksWithStatus(audit, ['blocker']))
      decideAll(ctx, seed, started.auditId, 'acknowledge_warnings', checksWithStatus(audit, ['warning']))
      decideAll(ctx, seed, started.auditId, 'accept_risk', checksWithStatus(audit, ['needs_user']))

      const noArt = preparationDocument(ctx, seed)
      const missing = thrownError(() =>
        ctx.services.live2dPreparation.markReady(
          seed.live2dProjectVersionId,
          noArt.rowVersion,
          started.auditId,
          IDS
        )
      )
      expect(missing.code).toBe('REQUEST_INVALID')
      expect(String(missing.details.reason)).toContain('useSourceDirectly')

      const otherAssetId = await ingest(ctx, twoSubjects.bytes, 'other-ready-art.png')
      const mismatched = patchPreparation(ctx, seed, { layerReadyArtAssetId: otherAssetId })
      const mismatch = thrownError(() =>
        ctx.services.live2dPreparation.markReady(
          seed.live2dProjectVersionId,
          mismatched.rowVersion,
          started.auditId,
          IDS
        )
      )
      expect(mismatch.code).toBe('REQUEST_INVALID')
      expect(String(mismatch.details.reason)).toContain('useSourceDirectly')

      const direct = patchPreparation(ctx, seed, { useSourceDirectly: true })
      const ready = ctx.services.live2dPreparation.markReady(
        seed.live2dProjectVersionId,
        direct.rowVersion,
        started.auditId,
        IDS
      )
      expect(ready.state).toMatchObject({ ready: true, auditId: started.auditId })
      expect(ctx.services.live2dProjects.getVersion(seed.live2dProjectVersionId).stage).toBe('layers')

      const operationCount = ctx.services.live2dDocuments.listOperations(ready.id).length
      const eventCount = ctx.db
        .prepare("select count(*) as count from event_log where type = 'live2d.preparation.ready'")
        .get() as { count: number }
      expect(eventCount.count).toBe(1)
      const repeated = ctx.services.live2dPreparation.markReady(
        seed.live2dProjectVersionId,
        ready.rowVersion,
        started.auditId,
        IDS
      )
      expect(repeated.rowVersion).toBe(ready.rowVersion)
      expect(ctx.services.live2dDocuments.listOperations(ready.id)).toHaveLength(operationCount)
      const repeatedEvents = ctx.db
        .prepare("select count(*) as count from event_log where type = 'live2d.preparation.ready'")
        .get() as { count: number }
      expect(repeatedEvents.count).toBe(1)
    } finally {
      await ctx.close()
    }
  })

  it('rolls back the document edit when the stage move fails', async () => {
    const { ctx, seed } = await fixture()
    try {
      const subjectAssetId = seed.primaryArtworkAssetId
      const started = await startAudit(ctx, seed, subjectAssetId, 'prep-atomic-1')
      const audit = await waitForReady(ctx, seed.live2dProjectVersionId, started.auditId)
      decideAll(ctx, seed, started.auditId, 'accept_risk', checksWithStatus(audit, ['blocker']))
      decideAll(ctx, seed, started.auditId, 'acknowledge_warnings', checksWithStatus(audit, ['warning']))
      decideAll(ctx, seed, started.auditId, 'accept_risk', checksWithStatus(audit, ['needs_user']))

      const document = patchPreparation(ctx, seed, { useSourceDirectly: true })
      const operationsBefore = ctx.services.live2dDocuments.listOperations(document.id).length
      const failingProjects = Object.create(ctx.services.live2dProjects) as Live2DProjectService
      failingProjects.setStage = () => {
        throw new AppError('ROW_VERSION_CONFLICT', { expected: 1, actual: 2 })
      }
      const failing = new Live2DPreparationService({
        db: ctx.db,
        clock: ctx.clock,
        audit: ctx.services.audit,
        events: ctx.eventStore,
        documents: ctx.services.live2dDocuments,
        projects: failingProjects,
        assets: ctx.services.assets,
        connections: ctx.services.providerConnections,
        agent: ctx.services.agent.harness,
        runScriptAudit
      })
      const failure = thrownError(() =>
        failing.markReady(seed.live2dProjectVersionId, document.rowVersion, started.auditId, IDS)
      )
      expect(failure.code).toBe('ROW_VERSION_CONFLICT')

      const after = preparationDocument(ctx, seed)
      expect(after.rowVersion).toBe(document.rowVersion)
      expect(after.state.ready).toBeUndefined()
      expect(ctx.services.live2dDocuments.listOperations(after.id)).toHaveLength(operationsBefore)
      expect(ctx.services.live2dProjects.getVersion(seed.live2dProjectVersionId).stage).toBe('preparation')
    } finally {
      await ctx.close()
    }
  })

  it('refuses ready on a stale audit and leaves the document untouched', async () => {
    const { ctx, seed } = await fixture()
    try {
      const subjectAssetId = await ingest(ctx, transparentSingle.bytes, 'stale-ready-subject.png')
      patchPreparation(ctx, seed, { subjectAssetId })
      const started = await startAudit(ctx, seed, subjectAssetId, 'prep-stale-1')
      await waitForReady(ctx, seed.live2dProjectVersionId, started.auditId)

      const replacement = await ingest(ctx, twoSubjects.bytes, 'stale-ready-other.png')
      patchPreparation(ctx, seed, {
        subjectAssetId: replacement,
        target: { ...TARGET, bodyRange: 'bust' }
      })
      const document = preparationDocument(ctx, seed)
      const operationsBefore = ctx.services.live2dDocuments.listOperations(document.id).length
      const stale = thrownError(() =>
        ctx.services.live2dPreparation.markReady(
          seed.live2dProjectVersionId,
          document.rowVersion,
          started.auditId,
          IDS
        )
      )
      expect(stale.code).toBe('LIVE2D_AUDIT_STALE')
      expect(
        ctx.services.live2dPreparation.getAudit(seed.live2dProjectVersionId, started.auditId).status
      ).toBe('stale')
      const after = preparationDocument(ctx, seed)
      expect(after.state.ready).toBeUndefined()
      expect(ctx.services.live2dDocuments.listOperations(after.id)).toHaveLength(operationsBefore)
      expect(ctx.services.live2dProjects.getVersion(seed.live2dProjectVersionId).stage).toBe('preparation')
    } finally {
      await ctx.close()
    }
  })

  it('rolls back a stale audit transition when its event cannot be persisted', async () => {
    const { ctx, seed } = await fixture()
    try {
      const subjectAssetId = await ingest(ctx, transparentSingle.bytes, 'stale-rollback.png')
      patchPreparation(ctx, seed, { subjectAssetId })
      const started = await startAudit(ctx, seed, subjectAssetId, 'prep-stale-rollback')
      await waitForReady(ctx, seed.live2dProjectVersionId, started.auditId)

      const replacement = await ingest(ctx, twoSubjects.bytes, 'stale-rollback-other.png')
      patchPreparation(ctx, seed, {
        subjectAssetId: replacement,
        target: { ...TARGET, bodyRange: 'bust' }
      })
      ctx.db.exec(`
        create trigger fail_stale_audit_event
        before insert on event_log
        when new.type = 'live2d.audit.stale'
        begin
          select raise(abort, 'forced stale event failure');
        end;
      `)

      const document = preparationDocument(ctx, seed)
      expect(() =>
        ctx.services.live2dPreparation.markReady(
          seed.live2dProjectVersionId,
          document.rowVersion,
          started.auditId,
          IDS
        )
      ).toThrow(/forced stale event failure/)
      expect(
        ctx.services.live2dPreparation.getAudit(seed.live2dProjectVersionId, started.auditId).status
      ).toBe('preview_ready')
    } finally {
      await ctx.close()
    }
  })
})

describe('live2d preparation routes', () => {
  it('starts, lists and finalizes audits without waiting inside the request', async () => {
    const { ctx, seed } = await fixture()
    try {
      const subjectAssetId = await ingest(ctx, transparentSingle.bytes, 'route-subject.png')
      patchPreparation(ctx, seed, { subjectAssetId })
      const url = `/api/v1/live2d-project-versions/${seed.live2dProjectVersionId}/preparation/audits`

      const missingKey = await ctx.app.inject({
        method: 'POST',
        url,
        headers: ctx.auth,
        payload: { subjectAssetId, target: TARGET }
      })
      expect(missingKey.statusCode).toBe(428)
      expect(missingKey.json<ProblemJson>().error.code).toBe('IDEMPOTENCY_KEY_REQUIRED')

      const invalidBody = await ctx.app.inject({
        method: 'POST',
        url,
        headers: { ...ctx.auth, 'idempotency-key': 'route-audit-invalid' },
        payload: { subjectAssetId, target: TARGET, extra: true }
      })
      expect(invalidBody.statusCode).toBe(400)
      expect(invalidBody.json<ProblemJson>().error.code).toBe('REQUEST_INVALID')

      const first = await ctx.app.inject({
        method: 'POST',
        url,
        headers: { ...ctx.auth, 'idempotency-key': 'route-audit-1' },
        payload: { subjectAssetId, target: TARGET }
      })
      expect(first.statusCode).toBe(202)
      const started = first.json<{ auditId: string; agentRunId: string }>()
      expect(started.auditId).toMatch(/^l2daud_/)
      expect(started.agentRunId).toMatch(/^arun_/)
      expect(first.headers.location).toBe(`${url}/${started.auditId}`)

      const replay = await ctx.app.inject({
        method: 'POST',
        url,
        headers: { ...ctx.auth, 'idempotency-key': 'route-audit-1' },
        payload: { subjectAssetId, target: TARGET }
      })
      expect(replay.statusCode).toBe(202)
      expect(replay.json()).toEqual(started)
      const auditRows = ctx.db
        .prepare(
          'select count(*) as count from live2d_suitability_audits where live2d_project_version_id = ?'
        )
        .get(seed.live2dProjectVersionId) as { count: number }
      expect(auditRows.count).toBe(1)

      const listed = await ctx.app.inject({ method: 'GET', url, headers: ctx.auth })
      expect(listed.statusCode).toBe(200)
      expect(listed.json<{ items: Live2DAuditDto[] }>().items.map((item) => item.id)).toEqual([
        started.auditId
      ])
      const detail = await ctx.app.inject({
        method: 'GET',
        url: `${url}/${started.auditId}`,
        headers: ctx.auth
      })
      expect(detail.statusCode).toBe(200)
      expect(detail.json<Live2DAuditDto>().agentRunId).toBe(started.agentRunId)

      const audit = await waitForReady(ctx, seed.live2dProjectVersionId, started.auditId)
      expect(audit.status).toBe('preview_ready')
      const needsUser = checksWithStatus(audit, ['needs_user'])
      const warnings = checksWithStatus(audit, ['warning'])
      expect(needsUser).toHaveLength(5)
      expect(warnings.length).toBeGreaterThan(0)

      const warned = await ctx.app.inject({
        method: 'POST',
        url: `${url}/${started.auditId}/decisions`,
        headers: ctx.auth,
        payload: { decision: 'acknowledge_warnings', checkIds: warnings, reason: '接受颜色警告' }
      })
      expect(warned.statusCode).toBe(200)

      const strictDecision = await ctx.app.inject({
        method: 'POST',
        url: `${url}/${started.auditId}/decisions`,
        headers: ctx.auth,
        payload: { decision: 'accept_risk', checkIds: [needsUser[0]], reason: '接受', extra: true }
      })
      expect(strictDecision.statusCode).toBe(400)

      const passedDecision = await ctx.app.inject({
        method: 'POST',
        url: `${url}/${started.auditId}/decisions`,
        headers: ctx.auth,
        payload: { decision: 'accept_risk', checkIds: ['canvas.bounds'], reason: '误放通过项' }
      })
      expect(passedDecision.statusCode).toBe(400)
      expect(passedDecision.json<ProblemJson>().error.code).toBe('REQUEST_INVALID')

      const decided = await ctx.app.inject({
        method: 'POST',
        url: `${url}/${started.auditId}/decisions`,
        headers: ctx.auth,
        payload: { decision: 'accept_risk', checkIds: needsUser, reason: '接受未知语义风险' }
      })
      expect(decided.statusCode).toBe(200)
      const decisions = decided.json<Live2DAuditDto>().decisions
      expect(decisions).toHaveLength(2)
      expect(decisions.map((decision) => decision.decision)).toEqual(['acknowledge_warnings', 'accept_risk'])
      expect(decisions[1]?.checkIds).toEqual(needsUser)

      const document = patchPreparation(ctx, seed, { useSourceDirectly: true })
      const readyUrl = `/api/v1/live2d-project-versions/${seed.live2dProjectVersionId}/preparation/ready`
      const noMatch = await ctx.app.inject({
        method: 'POST',
        url: readyUrl,
        headers: ctx.auth,
        payload: { auditId: started.auditId }
      })
      expect(noMatch.statusCode).toBe(428)
      expect(noMatch.json<ProblemJson>().error.code).toBe('PRECONDITION_REQUIRED')

      const wrongMatch = await ctx.app.inject({
        method: 'POST',
        url: readyUrl,
        headers: { ...ctx.auth, 'if-match': `"${document.rowVersion - 1}"` },
        payload: { auditId: started.auditId }
      })
      expect(wrongMatch.statusCode).toBe(409)
      expect(wrongMatch.json<ProblemJson>().error.code).toBe('ROW_VERSION_CONFLICT')

      const ready = await ctx.app.inject({
        method: 'POST',
        url: readyUrl,
        headers: { ...ctx.auth, 'if-match': `"${document.rowVersion}"` },
        payload: { auditId: started.auditId }
      })
      expect(ready.statusCode).toBe(200)
      expect(ready.headers.etag).toBe(`"${document.rowVersion + 1}"`)
      expect(ready.json<{ state: Record<string, unknown> }>().state).toMatchObject({
        ready: true,
        auditId: started.auditId
      })
      expect(ctx.services.live2dProjects.getVersion(seed.live2dProjectVersionId).stage).toBe('layers')

      const otherVersionId = newIdVersion(ctx, seed)
      const crossVersion = await ctx.app.inject({
        method: 'GET',
        url: `/api/v1/live2d-project-versions/${otherVersionId}/preparation/audits/${started.auditId}`,
        headers: ctx.auth
      })
      expect(crossVersion.statusCode).toBe(404)
    } finally {
      await ctx.close()
    }
  })
})

/** 第二个版本来自另一个立绘项目，审计行从不允许跨版本读取。 */
function newIdVersion(ctx: TestApp, seed: Live2DM0Seed): string {
  const project = ctx.services.live2dProjects.createProject(seed.secondaryProjectId, {}, IDS)
  if (project.activeVersionId === null) throw new Error('created project has no active version')
  return project.activeVersionId
}
