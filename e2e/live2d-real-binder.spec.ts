import { test, expect, type Page } from '@playwright/test'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Live2DDocumentDto, ModelBuildDto } from '../packages/contracts/src/live2d/live2d'
import type { Live2DAuditDto } from '../packages/contracts/src/live2d/live2d-preparation'
import { live2dRigDocumentStateSchema, markRigBound } from '../packages/contracts/src/live2d/live2d-rig'
import { ApiClient } from './helpers/api'
import { launchStudio, type StudioHandle } from './helpers/app'
import {
  acceptEditRun,
  decideAudit,
  importPsd,
  LIVE2D_TEST_TARGET,
  listBuilds,
  listDocuments,
  listLayerCandidates,
  listVersions,
  markPreparationReady,
  patchDocument,
  seedLive2DChain,
  setVersionStage,
  startAudit,
  startModelBuild,
  waitFor,
  waitForAudit,
  type Live2DChainSeed
} from './helpers/live2d'
import {
  binderSourceSummary,
  blockedMessage,
  collectBinderOutputFiles,
  createRealBinderEvidence,
  inspectRealBinderPrerequisites,
  writeRealBinderEvidence,
  type Psd2LiveBindingSource,
  type RealBinderEvidenceBuild,
  type RealBinderEvidenceFile,
  type RealBinderEvidenceModel,
  type RealBinderEvidencePrerequisites,
  type RealBinderMissingInput,
  type RealBinderPrerequisites
} from './helpers/real-binder'

interface PendingCheck {
  id: string
  status: string
}

const REAL_BUILD_TIMEOUT_MS = 20 * 60_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function pendingChecks(audit: Live2DAuditDto): PendingCheck[] {
  if (audit.report === null) return []
  const covered = new Set<string>()
  for (const decision of audit.decisions) {
    for (const checkId of decision.checkIds) covered.add(`${decision.decision}:${checkId}`)
  }
  return audit.report.checks
    .filter((check) => {
      if (check.status === 'warning') return !covered.has(`acknowledge_warnings:${check.id}`)
      if (check.status === 'blocker' || check.status === 'needs_user') {
        return !covered.has(`accept_risk:${check.id}`)
      }
      return false
    })
    .map((check) => ({ id: check.id, status: check.status }))
}

function canonicalParameterId(id: string): string {
  return id.toLowerCase().replace(/[^a-z0-9]/g, '')
}

function missingParameters(actual: readonly string[], expected: readonly string[]): string[] {
  const present = new Set(actual.map(canonicalParameterId))
  return expected.filter((id) => !present.has(canonicalParameterId(id)))
}

function evidencePrerequisites(prerequisites: RealBinderPrerequisites): RealBinderEvidencePrerequisites {
  return {
    psdPath: prerequisites.psdPath,
    psdSha256: prerequisites.psdSha256,
    expectedPsdSha256: prerequisites.expectedPsdSha256,
    cubismCorePath: prerequisites.cubismCorePath,
    source: binderSourceSummary(prerequisites.source),
    psd2liveVersion: prerequisites.psd2liveVersion,
    expectedMotionGroups: [...prerequisites.expectedMotionGroups],
    expectedParameterIds: [...prerequisites.expectedParameterIds]
  }
}

function timestampMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

function evidenceBuild(build: ModelBuildDto): RealBinderEvidenceBuild {
  const created = timestampMs(build.createdAt)
  const finished = timestampMs(build.finishedAt)
  return {
    id: build.id,
    status: build.status,
    sourceKind: build.sourceKind,
    binderVersion: build.binderVersion,
    binderDurationMs: created === null || finished === null ? null : Math.max(0, finished - created),
    inputHash: build.inputHash,
    inputManifest: build.inputManifest,
    createdAt: build.createdAt,
    finishedAt: build.finishedAt
  }
}

function evidenceModel(build: ModelBuildDto, outputFiles: RealBinderEvidenceFile[]): RealBinderEvidenceModel {
  const staticValidation = isRecord(build.stageValidation['staticValidation'])
    ? build.stageValidation['staticValidation']
    : build.stageValidation
  const probes = build.stageValidation['probes']
  return {
    entry: typeof staticValidation['entry'] === 'string' ? staticValidation['entry'] : null,
    staticValidation,
    outputFiles,
    probe: isRecord(probes) ? probes : null,
    stageValidation: build.stageValidation
  }
}

function sanitizeFailure(error: unknown, prerequisites: RealBinderPrerequisites): string {
  const raw = error instanceof Error ? error.message : String(error)
  const secret = prerequisites.source.mode === 'external' ? prerequisites.source.token : ''
  const redacted = secret.length === 0 ? raw : raw.split(secret).join('[REDACTED]')
  return redacted.slice(0, 1000)
}

async function currentVersion(api: ApiClient, projectId: string, versionId: string) {
  const versions = await listVersions(api, projectId)
  const version = versions.find((entry) => entry.id === versionId)
  if (version === undefined) throw new Error(`Live2D version ${versionId} disappeared`)
  return version
}

async function prepareVersion(api: ApiClient, seed: Live2DChainSeed, versionId: string): Promise<void> {
  const version = await currentVersion(api, seed.live2dProjectId, versionId)
  const artVersions = await api.getArtVersions(seed.artProjectId)
  const source = artVersions.items.find((item) => item.id === version.sourceArtVersionId)
  if (source === undefined) throw new Error('source ArtVersion is missing')
  const started = await startAudit(api, versionId, {
    subjectAssetId: source.artworkAssetId,
    target: LIVE2D_TEST_TARGET
  })
  let audit = await waitForAudit(api, versionId, started.auditId, 'preview_ready')
  for (let guard = 0; guard < 20; guard += 1) {
    const pending = pendingChecks(audit)
    if (pending.length === 0) break
    const check = pending[0]!
    audit = await decideAudit(
      api,
      versionId,
      audit.id,
      check.status === 'warning' ? 'acknowledge_warnings' : 'accept_risk',
      [check.id],
      `真实门禁确认 ${check.id}`
    )
  }
  if (pendingChecks(audit).length > 0) throw new Error('audit decisions did not settle')
  const preparation = (await listDocuments(api, versionId)).find(
    (document) => document.kind === 'preparation'
  )
  if (preparation === undefined) throw new Error('preparation document is missing')
  const ready = await patchDocument(api, preparation.id, preparation.rowVersion, {
    ...preparation.state,
    useSourceDirectly: true
  })
  await markPreparationReady(api, versionId, audit.id, ready.rowVersion)
  const prepared = await currentVersion(api, seed.live2dProjectId, versionId)
  if (prepared.stage !== 'layers') {
    throw new Error(`preparation did not advance to layers: ${prepared.stage}`)
  }
}

interface ImportedGoldenPsd {
  layerDocument: Live2DDocumentDto
  psdAssetId: string
  psdSha256: string
}

async function importGoldenPsd(
  api: ApiClient,
  versionId: string,
  psdBytes: Uint8Array
): Promise<ImportedGoldenPsd> {
  const psdSha256 = createHash('sha256').update(psdBytes).digest('hex')
  await importPsd(api, versionId, { bytes: Buffer.from(psdBytes), bytesSha256: psdSha256 })
  const candidates = await waitFor(
    () => listLayerCandidates(api, versionId),
    (items) =>
      items.some(
        (item) => item.proposalSchema === 'live2d-layer-document/1' && item.status === 'preview_ready'
      ),
    { label: 'golden PSD layer candidate', timeoutMs: 180_000 }
  )
  const candidate = candidates.find(
    (item) => item.proposalSchema === 'live2d-layer-document/1' && item.status === 'preview_ready'
  )
  if (candidate === undefined) throw new Error('golden PSD layer candidate is missing')
  const layerDocument = (await listDocuments(api, versionId)).find((document) => document.kind === 'layers')
  if (layerDocument === undefined) throw new Error('layers document is missing')
  const accepted = await acceptEditRun(api, layerDocument.id, candidate.id, layerDocument.rowVersion)
  const psdAssetId = accepted.state['bindingReadyPsdAssetId']
  if (typeof psdAssetId !== 'string' || psdAssetId.length === 0) {
    throw new Error('accepted PSD import did not record a binding-ready PSD')
  }
  return { layerDocument: accepted, psdAssetId, psdSha256 }
}

async function advanceToRig(
  api: ApiClient,
  seed: Live2DChainSeed,
  versionId: string,
  source: Psd2LiveBindingSource
): Promise<void> {
  let version = await currentVersion(api, seed.live2dProjectId, versionId)
  version = await setVersionStage(api, versionId, 'psd', version.rowVersion)
  await setVersionStage(api, versionId, 'rig', version.rowVersion)
  const documents = await listDocuments(api, versionId)
  const rigDocument = documents.find((document) => document.kind === 'rig')
  const layerDocument = documents.find((document) => document.kind === 'layers')
  if (rigDocument === undefined || layerDocument === undefined) {
    throw new Error('rig or layers document is missing')
  }
  const parsed = live2dRigDocumentStateSchema.safeParse(rigDocument.state)
  if (!parsed.success) throw new Error('rig document state is invalid')
  if (source.mode === 'managed' && source.launcher === 'Agent2LiveMcp') {
    const response = await api.json<Live2DDocumentDto>(
      'POST',
      `/api/v1/live2d-documents/${rigDocument.id}/bind`,
      {
        headers: { 'if-match': String(rigDocument.rowVersion) }
      }
    )
    expect(live2dRigDocumentStateSchema.parse(response.body.state).psd2live?.sha256).toHaveLength(64)
    return
  }
  const bound = markRigBound(parsed.data, layerDocument.contentHash)
  await patchDocument(
    api,
    rigDocument.id,
    rigDocument.rowVersion,
    bound as unknown as Record<string, unknown>
  )
}

function canvasTransformOf(layerDocument: Live2DDocumentDto): Record<string, unknown> {
  const width = layerDocument.state['width']
  const height = layerDocument.state['height']
  if (typeof width !== 'number' || typeof height !== 'number') {
    throw new Error('layers document has no canvas size')
  }
  return { width, height, offsetX: 0, offsetY: 0 }
}

async function waitForRealBuild(api: ApiClient, versionId: string, buildId: string): Promise<ModelBuildDto> {
  const build = await waitFor(
    async () => (await listBuilds(api, versionId)).find((entry) => entry.id === buildId) ?? null,
    (entry) => entry !== null && ['validation_pending', 'failed', 'unknown_outcome'].includes(entry.status),
    { label: `real binder build ${buildId} settling`, timeoutMs: REAL_BUILD_TIMEOUT_MS, intervalMs: 1_000 }
  )
  if (build === null) throw new Error(`real binder build ${buildId} was never observed`)
  return build
}

async function openLive2D(page: Page, seed: Live2DChainSeed, versionId: string, stage: 'rig'): Promise<void> {
  await page.evaluate(
    ({ characterId, projectId, version, targetStage }) => {
      window.location.hash = `#/characters/${encodeURIComponent(characterId)}/live2d?project=${encodeURIComponent(
        projectId
      )}&version=${encodeURIComponent(version)}&stage=${targetStage}`
    },
    {
      characterId: seed.characterId,
      projectId: seed.live2dProjectId,
      version: versionId,
      targetStage: stage
    }
  )
  await expect(page.getByTestId('live2d-shell')).toHaveAttribute('data-version-id', versionId, {
    timeout: 60_000
  })
}

async function waitForStageValidation(
  api: ApiClient,
  versionId: string,
  buildId: string
): Promise<ModelBuildDto> {
  const build = await waitFor(
    async () => (await listBuilds(api, versionId)).find((entry) => entry.id === buildId) ?? null,
    (entry) => entry?.stageValidation['schemaVersion'] === 'live2d-stage-validation/1',
    { label: `stage validation for ${buildId}`, timeoutMs: 120_000 }
  )
  if (build === null) throw new Error(`stage validation build ${buildId} was never observed`)
  return build
}

test.describe('real PSD2Live binder gate', () => {
  test.setTimeout(1_800_000)

  test('builds the fixed PSD to handoff_ready and records real export evidence', async () => {
    const startedAt = new Date().toISOString()
    const repoRoot = process.cwd()
    const inspection = await inspectRealBinderPrerequisites(process.env, repoRoot)
    if (inspection.prerequisites === null) {
      const missing: RealBinderMissingInput[] = inspection.missing
      const evidencePath = writeRealBinderEvidence(
        createRealBinderEvidence({
          status: 'blocked',
          startedAt,
          missing: missing.map((entry) => `${entry.input}: ${entry.reason}`)
        }),
        repoRoot
      )
      console.log(`real binder evidence: ${evidencePath}`)
      throw new Error(blockedMessage(inspection))
    }
    const prerequisites = inspection.prerequisites
    let studio: StudioHandle | null = null
    let buildForEvidence: ModelBuildDto | null = null
    let stageValidationBuild: ModelBuildDto | null = null
    let outputFiles: RealBinderEvidenceFile[] = []
    let versionStage: string | null = null
    try {
      const psdBytes = readFileSync(prerequisites.psdPath)
      studio = await launchRealStudio(prerequisites.source)
      const page = studio.page
      page.setDefaultTimeout(60_000)
      page.setDefaultNavigationTimeout(60_000)
      const api = new ApiClient(studio.endpoint)
      const seed = await seedLive2DChain(api)
      const versionId = seed.firstVersionId

      console.log(`preparing Live2D version ${versionId} with the mock preparation audit`)
      await prepareVersion(api, seed, versionId)
      const imported = await importGoldenPsd(api, versionId, psdBytes)
      if (imported.psdSha256 !== prerequisites.psdSha256) {
        throw new Error('imported PSD bytes do not match the preflight hash')
      }
      await advanceToRig(api, seed, versionId, prerequisites.source)

      console.log(`starting the real PSD2Live ${prerequisites.psd2liveVersion} binder build`)
      const startedBuild = await startModelBuild(api, versionId, {
        bindingReadyPsdAssetId: imported.psdAssetId,
        canvasTransform: canvasTransformOf(imported.layerDocument)
      })
      const build = await waitForRealBuild(api, versionId, startedBuild.buildId)
      buildForEvidence = build
      expect(build.status).toBe('validation_pending')
      expect(build.sourceKind).toBe('binder')
      // 成功构建冻结的是管线标记；安装侧版本由 preflight 的 MCP 版本或 PSD2LIVE_VERSION 记录。
      expect(build.binderVersion).toBe('psd2live')
      expect(build.inputManifest['sourceKind']).toBe('binder')
      expect(build.inputManifest['bindingReadyPsdAssetId']).toBe(imported.psdAssetId)

      const preview = await api.json<{ modelUrl: string; entry: string }>(
        'GET',
        `/api/v1/model-builds/${encodeURIComponent(build.id)}/preview`
      )
      expect(preview.body.modelUrl).toContain('agent2live-model://')
      const staticEntry = build.stageValidation['entry']
      if (typeof staticEntry === 'string') expect(preview.body.entry).toBe(staticEntry)
      outputFiles = collectBinderOutputFiles(join(studio.dataDir, 'live2d-models', build.id))
      expect(outputFiles.length).toBeGreaterThan(0)
      expect(outputFiles.some((file) => file.relativePath.toLowerCase().endsWith('.model3.json'))).toBe(true)
      expect(outputFiles.some((file) => file.relativePath.toLowerCase().endsWith('.moc3'))).toBe(true)

      await openLive2D(page, seed, versionId, 'rig')
      const canvas = page.getByTestId('rig-canvas')
      await expect(canvas).toHaveAttribute('data-state', 'ready', { timeout: 180_000 })
      const panel = page.getByTestId('handoff-ready')
      const idle = panel.getByTestId('rig-probe-idle')
      await expect(idle).toBeVisible({ timeout: 180_000 })
      await expect(idle).toContainText('通过')
      const motion = panel.getByTestId('rig-probe-motion')
      await expect(motion).toHaveAttribute('data-supported', 'true')
      await expect(motion).toContainText('通过')

      const submit = page.getByRole('button', { name: '提交体验验收' })
      await expect(submit).toBeEnabled({ timeout: 120_000 })
      await submit.click()
      const validated = await waitForStageValidation(api, versionId, build.id)
      stageValidationBuild = validated
      expect(validated.stageValidation['modelLoaded']).toBe(true)
      expect(validated.stageValidation['idlePassed']).toBe(true)
      const probes = validated.stageValidation['probes']
      if (!isRecord(probes)) throw new Error('stage validation probes are missing')
      expect(probes['idle']).toMatchObject({ passed: true })
      expect(probes['motion']).toMatchObject({ passed: true, required: true })
      const parameterIds = validated.stageValidation['parameterIds']
      if (!Array.isArray(parameterIds)) throw new Error('stage validation parameter ids are missing')
      const actualParameterIds = parameterIds.filter((id): id is string => typeof id === 'string')
      const missing = missingParameters(actualParameterIds, prerequisites.expectedParameterIds)
      expect(missing).toEqual([])

      const staticValidation = isRecord(validated.stageValidation['staticValidation'])
        ? validated.stageValidation['staticValidation']
        : build.stageValidation
      const capabilities = staticValidation['capabilities']
      if (isRecord(capabilities) && Array.isArray(capabilities['motions'])) {
        const motions = capabilities['motions'].filter((group): group is string => typeof group === 'string')
        for (const group of prerequisites.expectedMotionGroups) {
          expect(motions).toContain(group)
        }
      }

      const handoff = page.getByRole('button', { name: '标记交付就绪', exact: true })
      await expect(handoff).toBeEnabled({ timeout: 120_000 })
      await handoff.click()
      const handedVersion = await waitFor(
        async () =>
          (await listVersions(api, seed.live2dProjectId)).find((version) => version.id === versionId) ?? null,
        (version) => version?.stage === 'handoff_ready',
        { label: `version ${versionId} reaching handoff_ready`, timeoutMs: 120_000 }
      )
      if (handedVersion === null) throw new Error(`version ${versionId} was never observed`)
      versionStage = handedVersion.stage
      expect(handedVersion.stage).toBe('handoff_ready')
      await expect(panel).toContainText('已标记交付就绪')
      const petWindows = studio.app
        .windows()
        .filter((window) => window.url().includes('#/pet') || window.url().includes('/pet'))
      expect(petWindows).toHaveLength(0)

      const finalBuild = (await listBuilds(api, versionId)).find((entry) => entry.id === build.id)
      if (finalBuild === undefined) throw new Error('real binder build disappeared')
      expect(finalBuild.status).toBe('handoff_ready')
      buildForEvidence = finalBuild
      stageValidationBuild = finalBuild

      const evidencePath = writeRealBinderEvidence(
        createRealBinderEvidence({
          status: 'pass',
          startedAt,
          prerequisites: evidencePrerequisites(prerequisites),
          build: evidenceBuild(finalBuild),
          model: evidenceModel(finalBuild, outputFiles),
          versionStage: handedVersion.stage
        }),
        repoRoot
      )
      console.log(`real binder evidence: ${evidencePath}`)
    } catch (error) {
      const evidencePath = writeRealBinderEvidence(
        createRealBinderEvidence({
          status: 'failed',
          startedAt,
          failure: sanitizeFailure(error, prerequisites),
          prerequisites: evidencePrerequisites(prerequisites),
          build: buildForEvidence === null ? null : evidenceBuild(buildForEvidence),
          model: stageValidationBuild === null ? null : evidenceModel(stageValidationBuild, outputFiles),
          versionStage
        }),
        repoRoot
      )
      console.log(`real binder evidence: ${evidencePath}`)
      throw error
    } finally {
      if (studio !== null) await studio.close()
    }
  })
})

function launchRealStudio(source: Psd2LiveBindingSource) {
  return launchStudio('agent2live-live2d-real-', {
    env: source.mode === 'managed' ? { PSD2LIVE_DIR: source.directory } : {}
  })
}
