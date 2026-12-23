import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  hashCanonical,
  live2dLayerDocumentStateSchema,
  newId,
  sha256Hex,
  type ModelBuildDto
} from '@agent2live/contracts'
import { AppError } from '../../../src/platform/errors'
import type {
  BinderAdapter,
  BinderBuildRequest,
  BinderEvidence,
  BinderFile,
  BinderFileDescriptor,
  BinderResult
} from '../../../src/domains/live2d/rig/binder'
import { BinderBuildError } from '../../../src/domains/live2d/rig/binder'
import { parsePsdBytes } from '../../../src/domains/live2d/layers/psd-parser'
import {
  createLayerDocumentCandidate,
  layerCandidatePsdFromAsset
} from '../../../src/domains/live2d/layers/layer-document'
import { fixturePsdBytes } from '../../helpers/live2d-psd-fixture'
import { ModelBundleStore } from '../../../src/domains/live2d/rig/model-bundle-store'
import { buildZipArchive } from '../../../src/domains/live2d/rig/model-archive'
import { ModelPreviewService } from '../../../src/domains/live2d/rig/preview-service'
import { LIVE2D_STANDARD_PARAMETERS, validateModelBundle } from '../../../src/domains/live2d/rig/validation'
import type { RequestIds } from '../../../src/platform/services/request-ids'
import { createTestApp, type TestApp } from '../../helpers/app'
import { png } from '../../helpers/files'
import { seedLive2DM0, type Live2DM0Seed } from '../../helpers/seed-live2d-m0'

const IDS: RequestIds = { requestId: 'live2d-build-job-test', traceId: 'live2d-build-job-test' }

const ENCODER = new TextEncoder()

const CANVAS_TRANSFORM = { scale: 1.4, offsetX: 3, offsetY: -6, rotationDeg: 0 }

const ENTRY = 'Haru.model3.json'

interface FakeBinder extends BinderAdapter {
  requests: BinderBuildRequest[]
  setHandler(handler: (request: BinderBuildRequest) => Promise<BinderResult>): void
}

function createFakeBinder(handler: (request: BinderBuildRequest) => Promise<BinderResult>): FakeBinder {
  const requests: BinderBuildRequest[] = []
  let current = handler
  return {
    requests,
    setHandler(next) {
      current = next
    },
    async build(request) {
      requests.push(request)
      return current(request)
    }
  }
}

function moc3Bytes(version = 4): Uint8Array {
  const bytes = new Uint8Array(96)
  bytes.set(ENCODER.encode('MOC3'), 0)
  bytes[4] = version
  return bytes
}

interface ModelFilesOptions {
  mocVersion?: number
  mocMagic?: string
  groups?: string[]
  groupEntries?: Array<Record<string, unknown>>
  motions?: Record<string, Array<{ File: string }>>
  omitTexture?: boolean
  extraFiles?: Array<{ relativePath: string; bytes: Uint8Array }>
}

function model3Json(options: ModelFilesOptions = {}): Uint8Array {
  const groups = options.groups ?? ['ParamAngleX', 'ParamMouthOpenY']
  const motions = options.motions ?? { Idle: [{ File: 'motions/idle.motion3.json' }] }
  const json = {
    Version: 3,
    FileReferences: {
      Moc: 'Haru.moc3',
      Textures: options.omitTexture === true ? ['textures/missing.png'] : ['textures/texture_00.png'],
      Physics: 'Haru.physics3.json',
      Motions: motions,
      Expressions: [{ Name: 'smile', File: 'expressions/smile.exp3.json' }]
    },
    Groups: options.groupEntries ?? [{ Name: 'Param', Ids: groups }]
  }
  return ENCODER.encode(JSON.stringify(json))
}

async function modelFiles(options: ModelFilesOptions = {}): Promise<BinderFile[]> {
  const entries: Array<{ relativePath: string; bytes: Uint8Array }> = [
    { relativePath: ENTRY, bytes: model3Json(options) },
    { relativePath: 'Haru.moc3', bytes: moc3Bytes(options.mocVersion ?? 4) },
    { relativePath: 'Haru.physics3.json', bytes: ENCODER.encode('{"Physics":{}}') },
    { relativePath: 'motions/idle.motion3.json', bytes: ENCODER.encode('{"Version":3}') },
    { relativePath: 'expressions/smile.exp3.json', bytes: ENCODER.encode('{"Type":"Live2D Expression"}') }
  ]
  if (options.omitTexture !== true) {
    entries.push({ relativePath: 'textures/texture_00.png', bytes: new Uint8Array(await png(64, 64)) })
  }
  entries.push(...(options.extraFiles ?? []))
  if (options.mocMagic !== undefined) {
    const moc = new Uint8Array(96)
    moc.set(ENCODER.encode(options.mocMagic.padEnd(4, ' ').slice(0, 4)), 0)
    moc[4] = 4
    entries[1] = { relativePath: 'Haru.moc3', bytes: moc }
  }
  return entries.map((entry) => ({ ...entry, sha256: sha256Hex(entry.bytes) }))
}

/** 嵌套包的全部引用相对模型入口目录，ZIP 根目录不参与解析。 */
async function nestedModelFiles(): Promise<BinderFile[]> {
  const entry = 'Folder/model.model3.json'
  const json = {
    Version: 3,
    FileReferences: {
      Moc: 'model.moc3',
      Textures: ['textures/texture_00.png'],
      Motions: { Idle: [{ File: 'motions/idle.motion3.json' }] }
    },
    Groups: [{ Name: 'LipSync', Ids: ['PARAM_MOUTH_OPEN_Y'] }]
  }
  const entries: Array<{ relativePath: string; bytes: Uint8Array }> = [
    { relativePath: entry, bytes: ENCODER.encode(JSON.stringify(json)) },
    { relativePath: 'Folder/model.moc3', bytes: moc3Bytes(4) },
    { relativePath: 'Folder/textures/texture_00.png', bytes: new Uint8Array(await png(64, 64)) },
    { relativePath: 'Folder/motions/idle.motion3.json', bytes: ENCODER.encode('{"Version":3}') }
  ]
  return entries.map((value) => ({ ...value, sha256: sha256Hex(value.bytes) }))
}

function binderResult(files: BinderFile[], runDir = '/tmp/binder-run'): BinderResult {
  const evidence: BinderEvidence = {
    runDir,
    psdPath: join(runDir, 'input.psd'),
    exportDir: join(runDir, 'export'),
    target: 'moc3',
    serverName: 'fake-psd2live',
    binderVersion: 'psd2live@9.9.9',
    importJobId: 'import-job',
    exportJobId: 'export-job',
    projectId: 'project-fake',
    phases: [
      { step: 'worker', status: 'ok', durationMs: 1 },
      { step: 'collect', status: 'ok', durationMs: 1 }
    ],
    files: files.map(descriptorOf),
    partialFiles: [],
    reportedFiles: [],
    rigStateHash: sha256Hex(ENCODER.encode('{}')),
    binderState: {},
    processExited: false,
    startedAt: 1,
    finishedAt: 2
  }
  return {
    files,
    binderVersion: 'psd2live@9.9.9',
    providerVersion: 'fake-psd2live',
    evidence,
    durationMs: 1
  }
}

function descriptorOf(file: BinderFile): BinderFileDescriptor {
  return { relativePath: file.relativePath, sizeBytes: file.bytes.byteLength, sha256: file.sha256 }
}

interface JobFixture {
  ctx: TestApp
  seed: Live2DM0Seed
  versionId: string
  psdAssetId: string
  binder: FakeBinder
  files: BinderFile[]
}

async function seedPsdAsset(ctx: TestApp): Promise<string> {
  const blob = ctx.services.blobs.put(Buffer.from(`8BPS binding source ${newId('asset')}`))
  const id = newId('live2dPsdAsset')
  const metadata = {
    schemaVersion: 'live2d-psd-import/1',
    originalName: 'binding.psd',
    layers: [
      {
        id: 'face',
        name: 'face',
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        left: 0,
        top: 0,
        right: 64,
        bottom: 64
      }
    ]
  }
  ctx.db
    .prepare(
      `insert into live2d_psd_assets
       (id, sha256, byte_size, storage_key, width, height, layer_count, metadata_json, created_at)
       values (?, ?, ?, ?, 64, 64, 1, ?, ?)`
    )
    .run(id, blob.sha256, blob.byteSize, blob.storageKey, JSON.stringify(metadata), ctx.clock.now())
  return id
}

/** 准备一份可构建的版本：图层文档带 PSD 引用，绑定文档对齐当前图层 hash，阶段停在 rig。 */
async function buildFixture(
  options: {
    files?: BinderFile[]
    handler?: (request: BinderBuildRequest) => Promise<BinderResult>
    stage?: string
  } = {}
): Promise<JobFixture> {
  const files = options.files ?? (await modelFiles())
  const binder = createFakeBinder(
    options.handler ?? (async (request) => binderResult(files, request.workDir))
  )
  const ctx = await createTestApp({ binder })
  const seed = await seedLive2DM0(ctx)
  const psdAssetId = await seedPsdAsset(ctx)
  const layerState = await createBuildFixtureLayerState(ctx, psdAssetId)
  const layerBefore = ctx.services.live2dDocuments.get(seed.documentIds.layers)
  const layers = ctx.services.live2dDocuments.patch(
    layerBefore.id,
    { state: layerState },
    layerBefore.rowVersion,
    IDS
  )
  const rigBefore = ctx.services.live2dDocuments.get(seed.documentIds.rig)
  ctx.services.live2dDocuments.patch(
    rigBefore.id,
    {
      state: {
        schema: 'live2d-rig-document/1',
        sourceLayerContentHash: layers.contentHash,
        needsRebind: false,
        binderStateAssetId: null,
        parameters: [
          { id: 'ParamAngleX', min: -30, max: 30, defaultValue: 0 },
          { id: 'ParamMouthOpenY', min: 0, max: 1, defaultValue: 0 }
        ],
        parts: [{ id: 'face', layerIds: ['face'], parentId: null }],
        deformers: [],
        physics: null,
        validation: { passed: true, blockers: [], warnings: [] }
      }
    },
    rigBefore.rowVersion,
    IDS
  )
  ctx.db
    .prepare('update live2d_project_versions set stage = ? where id = ?')
    .run(options.stage ?? 'rig', seed.live2dProjectVersionId)
  return {
    ctx,
    seed,
    versionId: seed.live2dProjectVersionId,
    psdAssetId,
    binder,
    files
  }
}

async function startBuild(
  fixture: JobFixture,
  key = 'build-key-0001'
): Promise<{ buildId: string; jobId: string }> {
  return fixture.ctx.services.live2dBuildJobs.start(
    fixture.versionId,
    { bindingReadyPsdAssetId: fixture.psdAssetId, canvasTransform: { ...CANVAS_TRANSFORM } },
    key,
    IDS
  )
}

async function completeBuild(fixture: JobFixture): Promise<ModelBuildDto> {
  const started = await startBuild(fixture)
  await fixture.ctx.services.jobs.tick()
  return fixture.ctx.services.live2dBuilds.get(started.buildId)
}

async function readyBuild(): Promise<{ fixture: JobFixture; build: ModelBuildDto }> {
  const fixture = await buildFixture()
  const build = await completeBuild(fixture)
  return { fixture, build }
}

function thrownError(run: () => unknown): AppError {
  try {
    run()
  } catch (error) {
    return error as AppError
  }
  throw new Error('expected the call to throw')
}

async function thrownAsync(run: () => Promise<unknown>): Promise<AppError> {
  try {
    await run()
  } catch (error) {
    return error as AppError
  }
  throw new Error('expected the call to reject')
}

function countRows(ctx: TestApp, table: string): number {
  const row = ctx.db.prepare(`select count(*) as count from ${table}`).get() as { count: number }
  return row.count
}

function stageValidationOf(build: ModelBuildDto): Record<string, unknown> {
  return build.stageValidation
}

describe('live2d build job start', () => {
  it('rejects a rebind-required rig before creating any job or build', async () => {
    const fixture = await buildFixture()
    const { ctx, seed } = fixture
    try {
      const layer = ctx.services.live2dDocuments.get(seed.documentIds.layers)
      const rig = ctx.services.live2dDocuments.get(seed.documentIds.rig)
      const rebound = ctx.services.live2dDocuments.patch(
        rig.id,
        {
          state: {
            ...rig.state,
            needsRebind: true,
            sourceLayerContentHash: layer.contentHash
          }
        },
        rig.rowVersion,
        IDS
      )
      expect(rebound.state.needsRebind).toBe(true)
      const jobsBefore = countRows(ctx, 'jobs')
      const error = await thrownAsync(() => startBuild(fixture))
      expect(error.code).toBe('LIVE2D_RIG_REBIND_REQUIRED')
      expect(error.details).toEqual({
        projectVersionId: seed.live2dProjectVersionId,
        layerContentHash: layer.contentHash,
        rigLayerContentHash: layer.contentHash
      })
      expect(countRows(ctx, 'jobs')).toBe(jobsBefore)
      expect(countRows(ctx, 'model_builds')).toBe(0)
      expect(fixture.binder.requests).toHaveLength(0)
    } finally {
      await ctx.close()
    }
  })

  it('rejects stages that cannot build a binder model', async () => {
    for (const stage of ['preparation', 'layers']) {
      const fixture = await buildFixture({ stage })
      try {
        const error = await thrownAsync(() => startBuild(fixture))
        expect(error.code, stage).toBe('REQUEST_INVALID')
        expect(countRows(fixture.ctx, 'model_builds')).toBe(0)
      } finally {
        await fixture.ctx.close()
      }
    }
  })

  it('starts another build while the version stays handoff_ready', async () => {
    const fixture = await buildFixture({ stage: 'handoff_ready' })
    try {
      const started = await startBuild(fixture)
      expect(started.buildId.length).toBeGreaterThan(0)
      expect(countRows(fixture.ctx, 'model_builds')).toBe(1)
    } finally {
      await fixture.ctx.close()
    }
  })

  it('requires the layer document PSD reference and an existing PSD asset', async () => {
    const fixture = await buildFixture()
    const { ctx } = fixture
    try {
      const otherAssetId = await seedPsdAsset(ctx)
      const error = await thrownAsync(() =>
        ctx.services.live2dBuildJobs.start(
          fixture.versionId,
          { bindingReadyPsdAssetId: otherAssetId, canvasTransform: { ...CANVAS_TRANSFORM } },
          'build-key-0002',
          IDS
        )
      )
      expect(error.code).toBe('REQUEST_INVALID')
      expect(countRows(ctx, 'model_builds')).toBe(0)

      const layer = ctx.services.live2dDocuments.get(fixture.seed.documentIds.layers)
      ctx.services.live2dDocuments.patch(
        layer.id,
        { state: { ...layer.state, bindingReadyPsdAssetId: newId('live2dPsdAsset') } },
        layer.rowVersion,
        IDS
      )
      const missing = await thrownAsync(() => startBuild(fixture))
      expect(missing.code).toBe('REQUEST_INVALID')
      expect(countRows(ctx, 'model_builds')).toBe(0)
    } finally {
      await ctx.close()
    }
  })

  it('creates the job and immutable build snapshot in one transaction', async () => {
    const fixture = await buildFixture()
    const { ctx } = fixture
    try {
      const started = await startBuild(fixture)
      const build = ctx.services.live2dBuilds.get(started.buildId)
      expect(build.status).toBe('queued')
      expect(build.jobId).toBe(started.jobId)
      expect(build.live2dProjectVersionId).toBe(fixture.versionId)
      expect(build.bindingReadyPsdAssetId).toBe(fixture.psdAssetId)
      expect(build.canvasTransform).toEqual(CANVAS_TRANSFORM)
      expect(build.inputHash).toBe(hashCanonical(build.inputManifest))
      const job = ctx.services.jobs.get(started.jobId)
      expect(job.type).toBe('live2d.model_build')
      const jobRow = ctx.db.prepare('select payload_json from jobs where id = ?').get(started.jobId) as {
        payload_json: string
      }
      expect(JSON.parse(jobRow.payload_json)).toEqual({ buildId: started.buildId })
      expect(fixture.binder.requests).toHaveLength(0)

      const replay = await startBuild(fixture)
      expect(replay).toEqual(started)
      expect(countRows(ctx, 'model_builds')).toBe(1)
      expect(countRows(ctx, 'jobs')).toBe(1)
    } finally {
      await ctx.close()
    }
  })

  it('rejects an idempotency key reused with a different build input', async () => {
    const fixture = await buildFixture()
    const { ctx } = fixture
    try {
      await startBuild(fixture)
      const error = await thrownAsync(() =>
        ctx.services.live2dBuildJobs.start(
          fixture.versionId,
          {
            bindingReadyPsdAssetId: fixture.psdAssetId,
            canvasTransform: { ...CANVAS_TRANSFORM, scale: 2 }
          },
          'build-key-0001',
          IDS
        )
      )
      expect(error.code).toBe('IDEMPOTENCY_KEY_REUSED')
    } finally {
      await ctx.close()
    }
  })
})

describe('live2d model build job', () => {
  it('freezes the snapshot before the Binder starts and archives a validated model', async () => {
    const fixture = await buildFixture()
    const { ctx } = fixture
    try {
      const files = await modelFiles()
      let observed = { builds: 0, status: '', jobId: '' }
      fixture.binder.setHandler(async (request) => {
        const row = ctx.db.prepare('select status, job_id from model_builds').get() as {
          status: string
          job_id: string
        }
        observed = { builds: countRows(ctx, 'model_builds'), status: row.status, jobId: row.job_id }
        return binderResult(files, request.workDir)
      })
      const started = await startBuild(fixture)
      await ctx.services.jobs.tick()

      expect(observed).toEqual({ builds: 1, status: 'running', jobId: started.jobId })
      const build = ctx.services.live2dBuilds.get(started.buildId)
      expect(build.status).toBe('validation_pending')
      expect(build.finishedAt).not.toBeNull()
      expect(stageValidationOf(build)).toMatchObject({ schemaVersion: 'live2d-build-validation/1' })

      const artifacts = ctx.db
        .prepare('select id, entry, moc_version, capabilities_json from model_artifacts')
        .all() as Array<{ id: string; entry: string; moc_version: number; capabilities_json: string }>
      expect(artifacts).toHaveLength(1)
      expect(artifacts[0]).toMatchObject({ entry: ENTRY, moc_version: 4 })
      expect(JSON.parse(artifacts[0]!.capabilities_json)).toMatchObject({
        motions: ['Idle'],
        expressions: 1,
        physics: true,
        pose: false
      })
      expect(countRows(ctx, 'model_bundles')).toBe(1)
      expect(ctx.services.jobs.get(started.jobId).status).toBe('succeeded')
    } finally {
      await ctx.close()
    }
  })

  it('accepts a real export that only declares EyeBlink and LipSync groups', async () => {
    const files = await modelFiles({ groups: ['PARAM_EYE_L_OPEN', 'PARAM_EYE_R_OPEN', 'PARAM_MOUTH_OPEN_Y'] })
    const fixture = await buildFixture({ files })
    const { ctx } = fixture
    try {
      const build = await completeBuild(fixture)
      expect(build.status).toBe('validation_pending')
      expect(stageValidationOf(build)).toMatchObject({
        schemaVersion: 'live2d-build-validation/1',
        parameters: ['PARAM_EYE_L_OPEN', 'PARAM_EYE_R_OPEN', 'PARAM_MOUTH_OPEN_Y']
      })
      expect(countRows(ctx, 'model_artifacts')).toBe(1)
    } finally {
      await ctx.close()
    }
  })

  it('keeps partial evidence and never retries a failed Binder run', async () => {
    const fixture = await buildFixture()
    const { ctx } = fixture
    try {
      const partialFiles = [{ relativePath: 'Haru.model3.json', sizeBytes: 20, sha256: 'a'.repeat(64) }]
      fixture.binder.setHandler(async (request) => {
        await mkdir(join(request.workDir, 'export'), { recursive: true })
        await writeFile(join(request.workDir, 'export', 'partial.txt'), 'partial')
        const evidence: BinderEvidence = {
          runDir: join(request.workDir, 'run-1'),
          psdPath: join(request.workDir, 'run-1', 'input.psd'),
          exportDir: join(request.workDir, 'export'),
          target: 'moc3',
          serverName: 'fake-psd2live',
          binderVersion: null,
          importJobId: 'import-job',
          exportJobId: 'export-job',
          projectId: 'project-fake',
          phases: [{ step: 'export', status: 'failed', durationMs: 1, code: 'LIVE2D_BINDER_FAILED' }],
          files: [],
          partialFiles,
          reportedFiles: [],
          rigStateHash: sha256Hex(ENCODER.encode('{}')),
          binderState: null,
          processExited: false,
          startedAt: 1,
          finishedAt: 2
        }
        throw new BinderBuildError('LIVE2D_BINDER_FAILED', { step: 'export', reason: 'job_failed' }, evidence)
      })
      const started = await startBuild(fixture)
      await ctx.services.jobs.tick()

      const build = ctx.services.live2dBuilds.get(started.buildId)
      expect(build.status).toBe('failed')
      expect(stageValidationOf(build)).toMatchObject({
        schemaVersion: 'live2d-build-failure/1',
        code: 'LIVE2D_BINDER_FAILED',
        failure: { step: 'export', reason: 'job_failed' },
        partialFiles
      })
      const job = ctx.services.jobs.get(started.jobId)
      expect(job.status).toBe('failed')
      expect(job.attempts).toBe(1)
      const jobRow = ctx.db.prepare('select next_attempt_at from jobs where id = ?').get(started.jobId) as {
        next_attempt_at: number | null
      }
      expect(jobRow.next_attempt_at).toBeNull()
      expect(countRows(ctx, 'model_artifacts')).toBe(0)
      expect(countRows(ctx, 'model_bundles')).toBe(0)
      expect(existsSync(join(ctx.dataDir, 'live2d-builds', started.buildId))).toBe(true)

      await ctx.services.jobs.tick()
      expect(fixture.binder.requests).toHaveLength(1)
    } finally {
      await ctx.close()
    }
  })

  it('marks a timed-out Binder run as unknown_outcome', async () => {
    const fixture = await buildFixture()
    const { ctx } = fixture
    try {
      fixture.binder.setHandler(async (request) => {
        const evidence = binderResult([], request.workDir).evidence
        throw new BinderBuildError('LIVE2D_BINDER_TIMEOUT', { step: 'wait', timeoutMs: 1 }, evidence)
      })
      const started = await startBuild(fixture)
      await ctx.services.jobs.tick()
      const build = ctx.services.live2dBuilds.get(started.buildId)
      expect(build.status).toBe('unknown_outcome')
      expect(stageValidationOf(build)).toMatchObject({
        schemaVersion: 'live2d-build-failure/1',
        code: 'LIVE2D_BINDER_TIMEOUT'
      })
      expect(countRows(ctx, 'model_artifacts')).toBe(0)
    } finally {
      await ctx.close()
    }
  })

  const invalidBundles: Array<[string, ModelFilesOptions, string]> = [
    ['invalid moc3 magic', { mocMagic: 'NOPE' }, 'MODEL_QC_FAILED'],
    ['unsupported moc version', { mocVersion: 9 }, 'MODEL_RUNTIME_INCOMPATIBLE'],
    ['missing texture', { omitTexture: true }, 'MODEL_REFERENCE_INVALID'],
    [
      'path escape',
      { extraFiles: [{ relativePath: '../escape.json', bytes: ENCODER.encode('{}') }] },
      'MODEL_REFERENCE_INVALID'
    ],
    [
      'unsupported output file',
      { extraFiles: [{ relativePath: 'notes.txt', bytes: ENCODER.encode('notes') }] },
      'MODEL_REFERENCE_INVALID'
    ],
    [
      'editor metadata',
      { extraFiles: [{ relativePath: 'textures/.DS_Store', bytes: ENCODER.encode('metadata') }] },
      'MODEL_REFERENCE_INVALID'
    ],
    ['missing Idle motion', { motions: {} }, 'MODEL_QC_FAILED']
  ]

  it.each(invalidBundles)('rejects a bundle with %s', async (_name, options, expectedCode) => {
    const files = await modelFiles(options)
    const fixture = await buildFixture({ files })
    const { ctx } = fixture
    try {
      const started = await startBuild(fixture)
      await ctx.services.jobs.tick()
      const build = ctx.services.live2dBuilds.get(started.buildId)
      expect(build.status).toBe('failed')
      expect(stageValidationOf(build)).toMatchObject({
        schemaVersion: 'live2d-build-failure/1',
        code: expectedCode
      })
      expect(countRows(ctx, 'model_artifacts')).toBe(0)
      expect(countRows(ctx, 'model_bundles')).toBe(0)
      expect(ctx.services.jobs.get(started.jobId).status).toBe('failed')
    } finally {
      await ctx.close()
    }
  })

  it('never creates more than one artifact and keeps the frozen build after document edits', async () => {
    const fixture = await buildFixture()
    const { ctx } = fixture
    try {
      const build = await completeBuild(fixture)
      expect(build.status).toBe('validation_pending')
      expect(countRows(ctx, 'model_artifacts')).toBe(1)
      const beforeArtifact = ctx.db.prepare('select * from model_artifacts').get() as Record<string, unknown>

      const layer = ctx.services.live2dDocuments.get(fixture.seed.documentIds.layers)
      ctx.services.live2dDocuments.patch(
        layer.id,
        { state: { ...layer.state, width: 1280 } },
        layer.rowVersion,
        IDS
      )
      const preparation = ctx.services.live2dDocuments.get(fixture.seed.documentIds.preparation)
      ctx.services.live2dDocuments.patch(
        preparation.id,
        { state: { acceptance: { passed: false } } },
        preparation.rowVersion,
        IDS
      )

      expect(ctx.services.live2dBuilds.get(build.id)).toEqual(build)
      expect(ctx.db.prepare('select * from model_artifacts').get()).toEqual(beforeArtifact)
    } finally {
      await ctx.close()
    }
  })
})

describe('stage validation and handoff ready', () => {
  const probes = {
    idle: { passed: true },
    blink: { passed: true },
    speaking: { passed: true },
    motion: { passed: true },
    expression: { passed: true }
  }
  const parameterIds = [...LIVE2D_STANDARD_PARAMETERS]

  it('stores the exact evidence under the current build row version and keeps validation_pending', async () => {
    const { fixture, build } = await readyBuild()
    const { ctx } = fixture
    try {
      const stale = thrownError(() =>
        ctx.services.live2dBuilds.recordStageValidation(
          build.id,
          { modelLoaded: true, idlePassed: true, probes, parameterIds },
          build.rowVersion + 1,
          IDS
        )
      )
      expect(stale.code).toBe('ROW_VERSION_CONFLICT')

      const staticValidation = build.stageValidation
      const recordedAt = ctx.clock.now()
      const recorded = ctx.services.live2dBuilds.recordStageValidation(
        build.id,
        { modelLoaded: true, idlePassed: true, probes, parameterIds },
        build.rowVersion,
        IDS
      )
      expect(recorded.status).toBe('validation_pending')
      expect(recorded.rowVersion).toBe(build.rowVersion + 1)
      expect(recorded.stageValidation).toEqual({
        schemaVersion: 'live2d-stage-validation/1',
        modelLoaded: true,
        idlePassed: true,
        probes,
        parameterIds,
        staticValidation,
        recordedAt
      })
    } finally {
      await ctx.close()
    }
  })

  it('rejects a build owned by another project version', async () => {
    const { fixture, build } = await readyBuild()
    const { ctx, seed } = fixture
    try {
      const project = ctx.services.live2dProjects.getProject(seed.live2dProjectId)
      const otherVersion = ctx.services.live2dProjects.createVersion(
        seed.live2dProjectId,
        { sourceArtVersionId: seed.primaryArtVersionIds[0]!, allowDuplicateSource: true },
        project.rowVersion,
        IDS
      )
      ctx.db.prepare("update live2d_project_versions set stage = 'rig' where id = ?").run(otherVersion.id)
      ctx.services.live2dBuilds.recordStageValidation(
        build.id,
        { modelLoaded: true, idlePassed: true, probes, parameterIds },
        build.rowVersion,
        IDS
      )
      const current = ctx.services.live2dBuilds.get(build.id)
      const error = thrownError(() =>
        ctx.services.live2dBuilds.markHandoffReady(otherVersion.id, build.id, current.rowVersion, IDS)
      )
      expect(error.code).toBe('RESOURCE_NOT_FOUND')
      expect(error.details).toEqual({ resource: 'modelBuild' })
    } finally {
      await ctx.close()
    }
  })

  it('completes handoff without persisted stage evidence', async () => {
    const { fixture, build } = await readyBuild()
    const { ctx } = fixture
    try {
      const version = ctx.services.live2dBuilds.markHandoffReady(
        fixture.versionId,
        build.id,
        build.rowVersion,
        IDS
      )
      expect(version.stage).toBe('handoff_ready')
      expect(ctx.services.live2dBuilds.get(build.id).status).toBe('handoff_ready')
    } finally {
      await ctx.close()
    }
  })

  it('keeps recorded stage evidence without blocking handoff', async () => {
    const { fixture, build } = await readyBuild()
    const { ctx } = fixture
    try {
      const recorded = ctx.services.live2dBuilds.recordStageValidation(
        build.id,
        {
          modelLoaded: true,
          idlePassed: true,
          probes,
          parameterIds: ['ParamAngleX']
        },
        build.rowVersion,
        IDS
      )
      const version = ctx.services.live2dBuilds.markHandoffReady(
        fixture.versionId,
        build.id,
        recorded.rowVersion,
        IDS
      )
      expect(version.stage).toBe('handoff_ready')
      const handed = ctx.services.live2dBuilds.get(build.id)
      expect(handed.status).toBe('handoff_ready')
      expect(handed.stageValidation).toMatchObject({ parameterIds: ['ParamAngleX'] })
    } finally {
      await ctx.close()
    }
  })

  it('requires an unchanged build input hash', async () => {
    const { fixture, build } = await readyBuild()
    const { ctx } = fixture
    try {
      const recorded = ctx.services.live2dBuilds.recordStageValidation(
        build.id,
        { modelLoaded: true, idlePassed: true, probes, parameterIds },
        build.rowVersion,
        IDS
      )
      const rig = ctx.services.live2dDocuments.get(fixture.seed.documentIds.rig)
      ctx.services.live2dDocuments.patch(
        rig.id,
        {
          state: {
            ...rig.state,
            parameters: [
              ...(rig.state.parameters as unknown[]),
              { id: 'ParamAngleY', min: -30, max: 30, defaultValue: 0 }
            ]
          }
        },
        rig.rowVersion,
        IDS
      )
      const error = thrownError(() =>
        ctx.services.live2dBuilds.markHandoffReady(fixture.versionId, build.id, recorded.rowVersion, IDS)
      )
      expect(error.code).toBe('REQUEST_INVALID')
      expect(ctx.services.live2dProjects.getVersion(fixture.versionId).stage).toBe('rig')
      expect(ctx.services.live2dBuilds.get(build.id).status).toBe('validation_pending')

      // 用户回退到与快照一致的内容后，同一份验收证据重新有效。
      const current = ctx.services.live2dDocuments.get(fixture.seed.documentIds.rig)
      ctx.services.live2dDocuments.patch(
        current.id,
        {
          state: {
            ...current.state,
            parameters: (current.state.parameters as unknown[]).filter(
              (parameter) => (parameter as { id?: string }).id !== 'ParamAngleY'
            )
          }
        },
        current.rowVersion,
        IDS
      )
      const version = ctx.services.live2dBuilds.markHandoffReady(
        fixture.versionId,
        build.id,
        recorded.rowVersion,
        IDS
      )
      expect(version.stage).toBe('handoff_ready')
    } finally {
      await ctx.close()
    }
  })

  it('marks the build and version handoff_ready without handing off to the pet', async () => {
    const { fixture, build } = await readyBuild()
    const { ctx } = fixture
    try {
      const recorded = ctx.services.live2dBuilds.recordStageValidation(
        build.id,
        { modelLoaded: true, idlePassed: true, probes, parameterIds },
        build.rowVersion,
        IDS
      )
      const version = ctx.services.live2dBuilds.markHandoffReady(
        fixture.versionId,
        build.id,
        recorded.rowVersion,
        IDS
      )
      expect(version.stage).toBe('handoff_ready')
      expect(version.id).toBe(fixture.versionId)
      const handed = ctx.services.live2dBuilds.get(build.id)
      expect(handed.status).toBe('handoff_ready')
      expect(handed.rowVersion).toBe(recorded.rowVersion + 1)

      const artifact = ctx.db.prepare('select handed_off_at, handoff_target from model_artifacts').get() as {
        handed_off_at: number | null
        handoff_target: string | null
      }
      expect(artifact).toEqual({ handed_off_at: null, handoff_target: null })
      expect(ctx.services.live2dProjects.getVersion(fixture.versionId).stage).not.toBe('handed_off')
    } finally {
      await ctx.close()
    }
  })
})

describe('model preview service', () => {
  it('extracts a validated bundle and returns a protocol URL for the build entry', async () => {
    const fixture = await buildFixture()
    const { ctx } = fixture
    try {
      const build = await completeBuild(fixture)
      const preview = await ctx.services.live2dModelPreviews.get(build.id)
      expect(preview).toEqual({
        modelUrl: `agent2live-model://models/${build.id}/${ENTRY}`,
        entry: ENTRY
      })
      const root = join(ctx.dataDir, 'live2d-models', build.id)
      expect(existsSync(join(root, ENTRY))).toBe(true)
      expect(existsSync(join(root, 'Haru.moc3'))).toBe(true)
      expect(existsSync(join(root, 'textures', 'texture_00.png'))).toBe(true)
      expect(existsSync(join(ctx.dataDir, 'escape.txt'))).toBe(false)
      const cached = await ctx.services.live2dModelPreviews.get(build.id)
      expect(cached).toEqual(preview)
    } finally {
      await ctx.close()
    }
  })

  it.each([
    ['zip slip', '../escape.txt'],
    ['absolute path', '/tmp/escape.txt'],
    ['backslash path', '..\\escape.txt']
  ])('rejects unsafe preview entries: %s', async (_name, entryName) => {
    const fixture = await buildFixture()
    const { ctx } = fixture
    try {
      const build = await completeBuild(fixture)
      const store = new ModelBundleStore(ctx.dataDir)
      const zip = buildZipArchive([{ relativePath: entryName, bytes: ENCODER.encode('escape') }])
      const stored = store.put(zip)
      const bundleId = newId('modelBundle')
      ctx.db
        .prepare(
          `insert into model_bundles (id, sha256, byte_size, storage_key, entry, created_at)
           values (?, ?, ?, ?, ?, ?)`
        )
        .run(bundleId, stored.sha256, stored.byteSize, stored.storageKey, ENTRY, ctx.clock.now())
      ctx.db
        .prepare('update model_artifacts set bundle_id = ? where model_build_id = ?')
        .run(bundleId, build.id)

      const error = await thrownAsync(() => ctx.services.live2dModelPreviews.get(build.id))
      expect(error.code).toBe('MODEL_REFERENCE_INVALID')
      expect(existsSync(join(ctx.dataDir, 'escape.txt'))).toBe(false)
    } finally {
      await ctx.close()
    }
  })

  it('rejects a preview entry larger than the extraction limit', async () => {
    const fixture = await buildFixture()
    const { ctx } = fixture
    try {
      const build = await completeBuild(fixture)
      const store = new ModelBundleStore(ctx.dataDir)
      const zip = buildZipArchive([{ relativePath: ENTRY, bytes: ENCODER.encode('0123456789abcdef') }])
      const stored = store.put(zip)
      const bundleId = newId('modelBundle')
      ctx.db
        .prepare(
          `insert into model_bundles (id, sha256, byte_size, storage_key, entry, created_at)
           values (?, ?, ?, ?, ?, ?)`
        )
        .run(bundleId, stored.sha256, stored.byteSize, stored.storageKey, ENTRY, ctx.clock.now())
      ctx.db
        .prepare('update model_artifacts set bundle_id = ? where model_build_id = ?')
        .run(bundleId, build.id)

      const previews = new ModelPreviewService({
        db: ctx.db,
        dataDir: ctx.dataDir,
        limits: { maxEntryBytes: 8, maxTotalBytes: 64, maxEntries: 8 }
      })
      const error = await thrownAsync(() => previews.get(build.id))
      expect(error.code).toBe('MODEL_QC_FAILED')
      expect(existsSync(join(ctx.dataDir, 'live2d-models', build.id, ENTRY))).toBe(false)
    } finally {
      await ctx.close()
    }
  })

  it('requires an artifact before serving a preview', async () => {
    const fixture = await buildFixture()
    const { ctx } = fixture
    try {
      const started = await startBuild(fixture)
      const error = await thrownAsync(() => ctx.services.live2dModelPreviews.get(started.buildId))
      expect(error.code).toBe('MODEL_ENTRY_NOT_FOUND')
    } finally {
      await ctx.close()
    }
  })
})

async function patchTwoPixelLayers(fixture: JobFixture): Promise<void> {
  const { ctx, seed } = fixture
  const upload = async (width: number, height: number, color: { r: number; g: number; b: number }) => {
    const ingested = await ctx.services.assets.ingestGenerated({
      bytes: await png(width, height, color),
      mimeType: 'image/png',
      sourceRef: 'test-layer',
      modelRef: 'test-layer',
      minimumDimension: 1
    })
    return ingested.asset.id
  }
  const red = await upload(4, 4, { r: 200, g: 20, b: 20 })
  const blue = await upload(6, 6, { r: 20, g: 20, b: 200 })
  const layer = ctx.services.live2dDocuments.get(seed.documentIds.layers)
  const state = live2dLayerDocumentStateSchema.parse({
    ...layer.state,
    previewSpace: 'layer',
    items: [
      {
        id: 'bottom',
        name: 'bottom',
        role: 'body',
        bbox: [10, 10, 14, 14],
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        previewAssetId: red,
        pixelAssetId: red,
        locked: false
      },
      {
        id: 'top',
        name: 'top',
        role: 'face',
        bbox: [0, 0, 6, 6],
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        previewAssetId: blue,
        pixelAssetId: blue,
        locked: false
      }
    ]
  })
  const patched = ctx.services.live2dDocuments.patch(layer.id, { state }, layer.rowVersion, IDS)
  const rig = ctx.services.live2dDocuments.get(seed.documentIds.rig)
  ctx.services.live2dDocuments.patch(
    rig.id,
    {
      state: {
        ...rig.state,
        sourceLayerContentHash: patched.contentHash,
        needsRebind: false,
        parts: [{ id: 'bottom', layerIds: ['bottom'], parentId: null }]
      }
    },
    rig.rowVersion,
    IDS
  )
}

describe('model bundle validation', () => {
  it('reports capabilities, declared parameters and blockers for unsafe references', async () => {
    const valid = await validateModelBundle(await modelFiles(), {
      parameters: [{ id: 'ParamAngleX' }]
    })
    expect(valid.blockers).toEqual([])
    expect(valid.entry).toBe(ENTRY)
    expect(valid.mocVersion).toBe(4)
    expect(valid.capabilities).toEqual({
      motions: ['Idle'],
      expressions: 1,
      physics: true,
      pose: false
    })
    expect(valid.parameters).toEqual(['ParamAngleX', 'ParamMouthOpenY'])
    expect(valid.requiredParameters).toEqual(['ParamAngleX'])
    expect(valid.warnings).toEqual([])

    const escaped = await validateModelBundle(
      await modelFiles({ extraFiles: [{ relativePath: 'a/../b.json', bytes: ENCODER.encode('{}') }] }),
      {}
    )
    expect(escaped.blockers.some((blocker) => blocker.includes('path'))).toBe(true)
  })

  it('does not require model3 groups to mirror the full standard parameter set', async () => {
    const validation = await validateModelBundle(
      await modelFiles({ groups: ['PARAM_EYE_L_OPEN', 'PARAM_EYE_R_OPEN', 'PARAM_MOUTH_OPEN_Y'] }),
      {}
    )
    expect(validation.blockers).toEqual([])
    expect(validation.parameters).toEqual(['PARAM_EYE_L_OPEN', 'PARAM_EYE_R_OPEN', 'PARAM_MOUTH_OPEN_Y'])
    expect(validation.requiredParameters).toEqual([...LIVE2D_STANDARD_PARAMETERS])
  })

  it('reports only parameter groups and ignores part groups', async () => {
    const validation = await validateModelBundle(
      await modelFiles({
        groupEntries: [
          { Target: 'Parameter', Name: 'Param', Ids: ['ParamAngleX'] },
          { Target: 'Part', Name: 'Parts', Ids: ['part_head'] }
        ]
      }),
      {}
    )
    expect(validation.parameters).toEqual(['ParamAngleX'])
  })

  it('accepts moc versions 1 through 6 and warns above the 4.2 baseline', async () => {
    const v1 = await validateModelBundle(await modelFiles({ mocVersion: 1 }), {})
    expect(v1.blockers).toEqual([])
    expect(v1.mocVersion).toBe(1)
    expect(v1.warnings).toEqual([])

    const v6 = await validateModelBundle(await modelFiles({ mocVersion: 6 }), {})
    expect(v6.blockers).toEqual([])
    expect(v6.mocVersion).toBe(6)
    expect(v6.warnings.join(' ')).toMatch(/newer than the Cubism 4.2 baseline: 6/)

    const v9 = await validateModelBundle(await modelFiles({ mocVersion: 9 }), {})
    expect(v9.blockers).toContain('unsupported moc version: 9')
  })

  it('resolves references relative to a nested model entry', async () => {
    const nested = await validateModelBundle(await nestedModelFiles(), {})
    expect(nested.blockers).toEqual([])
    expect(nested.entry).toBe('Folder/model.model3.json')
    expect(nested.mocVersion).toBe(4)
    expect(nested.capabilities.motions).toEqual(['Idle'])
  })

  it('requires an Idle motion group at static validation', async () => {
    const validation = await validateModelBundle(
      await modelFiles({ motions: { Tap: [{ File: 'motions/idle.motion3.json' }] } }),
      {}
    )
    expect(validation.blockers).toContain('model has no Idle motion group')
  })

  it('rejects files outside the runtime model family', async () => {
    const validation = await validateModelBundle(
      await modelFiles({
        extraFiles: [
          { relativePath: 'notes.txt', bytes: ENCODER.encode('notes') },
          { relativePath: 'textures/.DS_Store', bytes: ENCODER.encode('metadata') }
        ]
      }),
      {}
    )
    expect(validation.blockers).toEqual(
      expect.arrayContaining([
        'unsupported model file type: notes.txt',
        'unsupported model file type: textures/.DS_Store'
      ])
    )
  })
})

describe('live2d composed layer PSD', () => {
  it('feeds the binder a PSD composed from layer document order and pixels', async () => {
    const fixture = await buildFixture()
    const { ctx, binder } = fixture
    try {
      await patchTwoPixelLayers(fixture)
      await completeBuild(fixture)
      const psd = parsePsdBytes({ bytes: binder.requests[0]!.psdBytes })
      expect(psd.layers.map((entry) => entry.name)).toEqual(['bottom', 'top'])
      expect(psd.layers[0]).toMatchObject({
        bounds: { left: 10, top: 10, right: 14, bottom: 14 }
      })
      expect(psd.layers[1]).toMatchObject({ bounds: { left: 0, top: 0, right: 6, bottom: 6 } })
    } finally {
      await ctx.close()
    }
  })
})

describe('live2d build rebuild', () => {
  it('starts a rebuild after the version was handed off', async () => {
    const fixture = await buildFixture({ stage: 'handed_off' })
    try {
      const started = await startBuild(fixture)
      expect(started.buildId.length).toBeGreaterThan(0)
      expect(countRows(fixture.ctx, 'model_builds')).toBe(1)
    } finally {
      await fixture.ctx.close()
    }
  })
})

describe('live2d build completion time', () => {
  it('records completion time and allows another build after handoff', async () => {
    const { fixture, build } = await readyBuild()
    const { ctx } = fixture
    try {
      const first = ctx.services.live2dBuilds.markHandoffReady(
        fixture.versionId,
        build.id,
        build.rowVersion,
        IDS
      )
      expect(first.stage).toBe('handoff_ready')
      expect(
        (
          ctx.db.prepare('select completed_at from model_builds where id = ?').get(build.id) as {
            completed_at: number | null
          }
        ).completed_at
      ).toBe(ctx.clock.now())

      ctx.db
        .prepare(`update live2d_project_versions set stage = 'handed_off' where id = ?`)
        .run(fixture.versionId)
      ctx.clock.advance(10)
      const started = await startBuild(fixture, 'build-key-after-handoff')
      await ctx.services.jobs.tick()
      const second = ctx.services.live2dBuilds.get(started.buildId)
      const version = ctx.services.live2dBuilds.markHandoffReady(
        fixture.versionId,
        second.id,
        second.rowVersion,
        IDS
      )
      expect(version.stage).toBe('handoff_ready')
      expect(ctx.services.live2dBuilds.get(second.id).status).toBe('handoff_ready')
      expect(
        (
          ctx.db.prepare('select completed_at from model_builds where id = ?').get(second.id) as {
            completed_at: number | null
          }
        ).completed_at
      ).toBe(ctx.clock.now())
    } finally {
      await ctx.close()
    }
  })
})

describe('PSD2Live project archives', () => {
  it('fails without falling back to PSD when the frozen binding archive is missing', async () => {
    const fixture = await buildFixture()
    const { ctx, seed } = fixture
    try {
      const docs = ctx.services.live2dDocuments
      const rig = docs.get(seed.documentIds.rig)
      const psd2live = { sha256: 'a'.repeat(64), version: '3.4.0' }
      docs.applyEdit(
        rig.id,
        { state: { ...rig.state, psd2live }, source: 'manual', editRunId: null },
        rig.rowVersion,
        IDS
      )
      const build = await completeBuild(fixture)
      expect(build.status).toBe('failed')
      expect(fixture.binder.requests).toHaveLength(0)
    } finally {
      await ctx.close()
    }
  })

  it('re-exports the frozen binding archive without recomposing the layer document', async () => {
    const fixture = await buildFixture()
    const { ctx, seed, binder } = fixture
    try {
      const docs = ctx.services.live2dDocuments
      const rig = docs.get(seed.documentIds.rig)
      const archive = ctx.services.blobs.put(Buffer.from('frozen psd2live archive bytes'))
      docs.applyEdit(
        rig.id,
        {
          state: { ...rig.state, psd2live: { sha256: archive.sha256, version: '3.4.0' } },
          source: 'manual',
          editRunId: null
        },
        rig.rowVersion,
        IDS
      )
      const build = await completeBuild(fixture)
      expect(build.status).toBe('validation_pending')
      expect(binder.requests).toHaveLength(1)
      expect(binder.requests[0]!.archive).toBe(true)
      expect(Buffer.from(binder.requests[0]!.psdBytes).toString('utf8')).toBe('frozen psd2live archive bytes')
    } finally {
      await ctx.close()
    }
  })
})

async function createBuildFixtureLayerState(
  ctx: TestApp,
  psdAssetId: string
): Promise<Record<string, unknown>> {
  const facePixels = await ctx.services.assets.ingestGenerated({
    bytes: await png(512, 512, { r: 240, g: 205, b: 180 }),
    mimeType: 'image/png',
    sourceRef: 'test-layer',
    modelRef: 'test-layer',
    minimumDimension: 1
  })
  return {
    schema: 'live2d-layer-document/1',
    sourceKind: 'psd_import',
    width: 1024,
    height: 1024,
    bindingReadyPsdAssetId: psdAssetId,
    previewSpace: 'layer',
    items: [
      {
        id: 'face',
        name: 'face',
        role: 'face',
        bbox: [0, 0, 512, 512],
        visible: true,
        opacity: 1,
        blendMode: 'normal',
        previewAssetId: facePixels.asset.id,
        pixelAssetId: facePixels.asset.id,
        locked: false
      }
    ],
    layerStates: [],
    validation: { passed: true, blockers: [], warnings: [] }
  }
}

function candidateStateWithEdits(psdAsset: { id: string }, mutate: boolean) {
  const candidate = live2dLayerDocumentStateSchema.parse(
    createLayerDocumentCandidate({
      parsedPsd: layerCandidatePsdFromAsset(psdAsset as never),
      sourceKind: 'psd_import',
      sourceAssetId: psdAsset.id
    })
  )
  return {
    ...candidate,
    items: candidate.items.map((item) => {
      const { pixelAssetId: _pixel, ...legacy } = item
      if (item.name === 'face') {
        return mutate
          ? {
              ...legacy,
              name: 'face-edited',
              opacity: 0.7,
              bbox: [0, 0, 100, 100] as [number, number, number, number]
            }
          : { ...legacy, name: 'face-edited', opacity: 0.7 }
      }
      if (item.name === 'hair') return { ...legacy, visible: true }
      return legacy
    })
  }
}

async function legacyFixture(mutate: boolean) {
  const files = await modelFiles()
  const binder = createFakeBinder(async (request) => binderResult(files, request.workDir))
  const ctx = await createTestApp({
    binder,
    psdParse: async ({ bytes, limits }) => parsePsdBytes({ bytes, limits })
  })
  const seed = await seedLive2DM0(ctx)
  const psd = await ctx.services.live2dPsdAssets.ingest({
    bytes: fixturePsdBytes(),
    originalName: 'source.psd'
  })
  const state = candidateStateWithEdits(psd, mutate)
  const layerBefore = ctx.services.live2dDocuments.get(seed.documentIds.layers)
  const layers = ctx.services.live2dDocuments.patch(
    layerBefore.id,
    { state: state as unknown as Record<string, unknown> },
    layerBefore.rowVersion,
    IDS
  )
  const rigBefore = ctx.services.live2dDocuments.get(seed.documentIds.rig)
  ctx.services.live2dDocuments.patch(
    rigBefore.id,
    {
      state: {
        ...rigBefore.state,
        sourceLayerContentHash: layers.contentHash,
        needsRebind: false
      }
    },
    rigBefore.rowVersion,
    IDS
  )
  ctx.db
    .prepare(`update live2d_project_versions set stage = 'rig' where id = ?`)
    .run(seed.live2dProjectVersionId)
  const started = await ctx.services.live2dBuildJobs.start(
    seed.live2dProjectVersionId,
    { bindingReadyPsdAssetId: psd.id, canvasTransform: { ...CANVAS_TRANSFORM } },
    'legacy-pixel-build-0001',
    IDS
  )
  await ctx.services.jobs.tick()
  return {
    ctx,
    binder,
    psdAssetId: psd.id,
    layerDocumentId: layers.id,
    build: ctx.services.live2dBuilds.get(started.buildId)
  }
}

describe('live2d stage validation parameter evidence', () => {
  it('requires explicit parameter evidence and ignores probe-shaped parameter lists', async () => {
    const { fixture, build } = await readyBuild()
    const { ctx } = fixture
    try {
      const post = (body: Record<string, unknown>) =>
        ctx.app.inject({
          method: 'POST',
          url: `/api/v1/model-builds/${build.id}/stage-validation`,
          headers: { ...ctx.auth, 'if-match': `"${String(build.rowVersion)}"` },
          payload: body
        })

      const probeOnly = await post({
        modelLoaded: true,
        idlePassed: true,
        probes: { parameterIds: ['ParamAngleX'] }
      })
      expect(probeOnly.statusCode).toBe(400)
      expect(probeOnly.json<{ error: { code: string } }>().error.code).toBe('REQUEST_INVALID')

      const missingExplicit = await post({
        modelLoaded: true,
        idlePassed: true,
        probes: { idle: { passed: true } }
      })
      expect(missingExplicit.statusCode).toBe(400)

      const conflicting = await post({
        modelLoaded: true,
        idlePassed: true,
        probes: {
          parameterIds: { passed: true, required: false, parameterIds: ['ParamMouthOpenY'] }
        },
        parameterIds: ['ParamAngleX', 'ParamMouthOpenY']
      })
      expect(conflicting.statusCode).toBe(200)
      const recorded = conflicting.json<ModelBuildDto>()
      expect(recorded.stageValidation['parameterIds']).toEqual(['ParamAngleX', 'ParamMouthOpenY'])
      expect(recorded.stageValidation['probes']).toEqual({
        parameterIds: { passed: true, required: false, parameterIds: ['ParamMouthOpenY'] }
      })
    } finally {
      await ctx.close()
    }
  })
})

describe('live2d legacy layer pixel rebuild', () => {
  it('rebuilds missing native pixels from the bound PSD so later edits reach the binder', async () => {
    const fixture = await legacyFixture(false)
    const { ctx, binder } = fixture
    try {
      expect(fixture.build.status).toBe('validation_pending')
      expect(binder.requests).toHaveLength(1)
      const psd = parsePsdBytes({ bytes: binder.requests[0]!.psdBytes })
      expect(psd.layers.map((layer) => layer.name)).toEqual([
        'body',
        'face-edited',
        'hair',
        'eyes',
        'mouth',
        'extras',
        'eyebrows',
        'note',
        'adjust'
      ])
      const face = psd.layers.find((layer) => layer.name === 'face-edited')!
      expect(face.bounds).toEqual({ left: 252, top: 140, right: 772, bottom: 700 })
      expect(face.opacity).toBeCloseTo(0.7, 2)
      expect(face.pixel).not.toBeNull()
      const hair = psd.layers.find((layer) => layer.name === 'hair')!
      expect(hair.visible).toBe(true)
      const adjust = psd.layers.find((layer) => layer.name === 'adjust')!
      expect(adjust.pixel).toBeNull()
    } finally {
      await ctx.close()
    }
  })
})

describe('live2d legacy layer pixel rebuild rejection', () => {
  it('blocks the silent imported-PSD fallback when later edits cannot be rebuilt', async () => {
    const fixture = await legacyFixture(true)
    const { ctx, binder } = fixture
    try {
      expect(fixture.build.status).toBe('failed')
      expect(binder.requests).toHaveLength(0)
      const stored = ctx.services.live2dDocuments.get(fixture.layerDocumentId)
      const patchedState = stored.state as { items: Array<{ name: string; bbox: number[] }> }
      const face = patchedState.items.find((item) => item.name === 'face-edited')
      expect(face?.bbox).toEqual([0, 0, 100, 100])
    } finally {
      await ctx.close()
    }
  })
})
