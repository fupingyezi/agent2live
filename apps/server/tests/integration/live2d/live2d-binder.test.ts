import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { getErrorDefinition } from '@agent2live/contracts'
import { FakeClock } from '../../../src/platform/services/clock'
import {
  BinderBuildError,
  createPsd2LiveBinder,
  type BinderEvidence,
  type BinderResult
} from '../../../src/domains/live2d/rig/binder'
import { connectPsd2Live, type Psd2LiveOperation } from '../../../src/domains/live2d/rig/psd2live-client'
import {
  Psd2LiveWorkerManager,
  type Psd2LiveSpawnInput,
  type Psd2LiveSpawner,
  type Psd2LiveWorkerProcess,
  type WorkerTimers
} from '../../../src/domains/live2d/rig/worker-manager'
import {
  FAKE_PSD2LIVE_INITIAL_STATE,
  FAKE_PSD2LIVE_STATE,
  startFakePsd2Live,
  type FakePsd2Live,
  type FakePsd2LiveOptions
} from '../../helpers/fake-psd2live'

const encoder = new TextEncoder()

const PSD_BYTES = encoder.encode('8BPS fake layered psd')

const RIG_STATE = {
  schema: 'psd2live-state/1',
  parts: [{ id: 'face', layerIds: ['layer-face'] }]
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function callNames(server: FakePsd2Live | undefined): string[] {
  return (server?.calls ?? []).map((call) => call.operation ?? call.name)
}

function operationCall(server: FakePsd2Live | undefined, operation: string) {
  return server?.calls.find((call) => call.operation === operation)
}

const cleanups: Array<() => Promise<void> | void> = []

const tempDirs: string[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  for (const dir of tempDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function tempWorkDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'agent2live-binder-'))
  tempDirs.push(dir)
  return dir
}

function counter(prefix: string): () => string {
  let value = 0
  return () => {
    value += 1
    return `${prefix}-${value}`
  }
}

interface FakeChild extends Psd2LiveWorkerProcess {
  killed: boolean
}

interface SpawnedFake {
  input: Psd2LiveSpawnInput
  child: FakeChild
  server: FakePsd2Live
}

interface FakeSpawner {
  spawn: Psd2LiveSpawner
  spawned: SpawnedFake[]
}

function createFakeSpawner(options: FakePsd2LiveOptions = {}): FakeSpawner {
  const spawned: SpawnedFake[] = []
  const spawn: Psd2LiveSpawner = async (input) => {
    const token = input.env['PSD2LIVE_MCP_TOKEN'] ?? ''
    const server = await startFakePsd2Live({ ...options, token })
    const listeners = new Set<() => void>()
    let exited = false
    const markExit = (): void => {
      if (exited) return
      exited = true
      for (const listener of listeners) listener()
    }
    server.onCrash(markExit)
    const child: FakeChild = {
      killed: false,
      get exited() {
        return exited
      },
      kill: () => {
        child.killed = true
        markExit()
        void server.close()
      },
      onExit: (listener) => {
        listeners.add(listener)
        if (exited) listener()
      }
    }
    spawned.push({ input, child, server })
    return { process: child, url: server.url }
  }
  return { spawn, spawned }
}

interface ManualTimer {
  callback: () => void
  delayMs: number
  cleared: boolean
}

function createManualTimers(): { timers: ManualTimer[]; api: WorkerTimers } {
  const timers: ManualTimer[] = []
  return {
    timers,
    api: {
      setTimeout(callback, delayMs) {
        const timer: ManualTimer = { callback, delayMs, cleared: false }
        timers.push(timer)
        return timer
      },
      clearTimeout(handle) {
        const timer = handle as ManualTimer
        timer.cleared = true
      }
    }
  }
}

function managerWith(
  spawner: FakeSpawner,
  env: NodeJS.ProcessEnv = {},
  extras: {
    clock?: FakeClock
    timers?: WorkerTimers
    idleTimeoutMs?: number
    tokenFactory?: () => string
    idFactory?: () => string
  } = {}
): Psd2LiveWorkerManager {
  const manager = new Psd2LiveWorkerManager({
    env,
    spawn: spawner.spawn,
    clock: extras.clock ?? new FakeClock(0),
    ...(extras.timers === undefined ? {} : { timers: extras.timers }),
    idleTimeoutMs: extras.idleTimeoutMs ?? 0,
    tokenFactory: extras.tokenFactory ?? counter('token'),
    idFactory: extras.idFactory ?? counter('run')
  })
  cleanups.push(() => manager.close())
  return manager
}

async function buildAndCatch(
  binder: ReturnType<typeof createPsd2LiveBinder>,
  workDir: string,
  signal: AbortSignal
): Promise<unknown> {
  return binder
    .build({ psdBytes: PSD_BYTES, rigState: RIG_STATE, workDir, signal })
    .catch((error: unknown) => error)
}

function expectBinderError(error: unknown): BinderBuildError {
  expect(error).toBeInstanceOf(BinderBuildError)
  return error as BinderBuildError
}

function evidenceOf(error: BinderBuildError): BinderEvidence {
  return error.evidence
}

describe('psd2live binder error contracts', () => {
  it('registers bounded details for every binder error code', () => {
    for (const code of [
      'LIVE2D_BINDER_UNAVAILABLE',
      'LIVE2D_BINDER_FAILED',
      'LIVE2D_BINDER_TIMEOUT',
      'LIVE2D_BINDER_CANCELLED',
      'LIVE2D_CORE_MISSING'
    ]) {
      expect(getErrorDefinition(code).code).toBe(code)
    }
    expect(getErrorDefinition('LIVE2D_BINDER_UNAVAILABLE').httpStatus).toBe(503)
    expect(getErrorDefinition('LIVE2D_BINDER_UNAVAILABLE').retryable).toBe(true)
    expect(getErrorDefinition('LIVE2D_BINDER_FAILED').httpStatus).toBe(502)
    expect(getErrorDefinition('LIVE2D_BINDER_FAILED').retryable).toBe(false)
    expect(getErrorDefinition('LIVE2D_BINDER_TIMEOUT').httpStatus).toBe(504)
    expect(getErrorDefinition('LIVE2D_BINDER_TIMEOUT').retryable).toBe(false)
    expect(getErrorDefinition('LIVE2D_BINDER_CANCELLED').category).toBe('cancelled')
    expect(getErrorDefinition('LIVE2D_BINDER_CANCELLED').httpStatus).toBe(499)
    expect(getErrorDefinition('LIVE2D_CORE_MISSING').httpStatus).toBe(503)
    expect(
      getErrorDefinition('LIVE2D_BINDER_FAILED').detailsSchema.safeParse({
        step: 'wait',
        reason: 'x'.repeat(201)
      }).success
    ).toBe(false)
    expect(
      getErrorDefinition('LIVE2D_BINDER_UNAVAILABLE').detailsSchema.safeParse({ reason: 'auth_failed' })
        .success
    ).toBe(true)
  })
})

describe('psd2live client', () => {
  it('rejects top-level tools outside the allowlist before contacting the server', async () => {
    const server = await startFakePsd2Live()
    cleanups.push(() => server.close())
    const client = await connectPsd2Live({ url: server.url, token: server.token })
    cleanups.push(() => client.close())

    await expect(
      client.callTool(
        'project_import_psd',
        { request: {} },
        { signal: new AbortController().signal, timeoutMs: 1_000 }
      )
    ).rejects.toMatchObject({
      code: 'LIVE2D_BINDER_FAILED',
      details: { step: 'protocol', reason: 'tool_not_allowed' }
    })
    expect(server.calls).toHaveLength(0)
  })

  it('rejects workspace operations outside the allowlist before contacting the server', async () => {
    const server = await startFakePsd2Live()
    cleanups.push(() => server.close())
    const client = await connectPsd2Live({ url: server.url, token: server.token })
    cleanups.push(() => client.close())

    await expect(
      client.callOperation(
        'project_delete_psd' as Psd2LiveOperation,
        { request_id: 'req-1' },
        { signal: new AbortController().signal, timeoutMs: 1_000 }
      )
    ).rejects.toMatchObject({
      code: 'LIVE2D_BINDER_FAILED',
      details: { step: 'protocol', reason: 'operation_not_allowed' }
    })
    expect(server.calls).toHaveLength(0)
  })

  it('validates tool result payloads instead of trusting free-form text', async () => {
    const server = await startFakePsd2Live({
      handleCall: ({ call }) =>
        call.name === 'workspace_inspect' ? { kind: 'text', text: 'not-json' } : undefined
    })
    cleanups.push(() => server.close())
    const client = await connectPsd2Live({ url: server.url, token: server.token })
    cleanups.push(() => client.close())

    await expect(
      client.readState({}, { signal: new AbortController().signal, timeoutMs: 1_000 })
    ).rejects.toMatchObject({
      code: 'LIVE2D_BINDER_FAILED',
      details: { step: 'protocol', reason: 'malformed_result' }
    })
  })
})

describe('psd2live binder', () => {
  it('runs import, export and job wait in order and returns the exported file family', async () => {
    const spawner = createFakeSpawner()
    const manager = managerWith(spawner, { PSD2LIVE_DIR: '/fake/psd2live' })
    const binder = createPsd2LiveBinder({ workers: manager })
    const workDir = await tempWorkDir()

    const result = await binder.build({
      psdBytes: PSD_BYTES,
      rigState: RIG_STATE,
      workDir,
      signal: new AbortController().signal
    })

    const server = spawner.spawned[0]?.server
    expect(server).toBeDefined()
    expect(callNames(server)).toEqual([
      'workspace_inspect',
      'project_import_psd',
      'job_wait',
      'project_export_target',
      'job_wait'
    ])
    expect(result.binderVersion).toBe('psd2live@3.4.0')
    expect(result.providerVersion).toBe('fake-psd2live')
    expect(result.files.map((file) => file.relativePath)).toEqual([
      'model/model3.json',
      'model/texture_00.png'
    ])
    expect(result.files[0]?.bytes).toEqual(encoder.encode('{"Version":3}'))
    expect(result.files[1]?.bytes).toEqual(new Uint8Array([1, 2, 3, 4]))
    expect(result.evidence.phases.map((phase) => phase.step)).toEqual([
      'worker',
      'connect',
      'import',
      'export',
      'wait',
      'collect'
    ])
    expect(result.evidence.processExited).toBe(false)
    expect(spawner.spawned[0]?.input.env['PSD2LIVE_MCP_TOKEN']).toBe('token-1')

    const importRequest = operationCall(server, 'project_import_psd')?.request ?? {}
    expect(String(importRequest['path'])).toContain('input.psd')
    expect(importRequest['modifiers']).toBeUndefined()
    expect(importRequest['discard_unsaved']).toBe(true)
    expect(importRequest['project_id']).toBeNull()
    expect(importRequest['state']).toBe(FAKE_PSD2LIVE_INITIAL_STATE)
    expect(typeof importRequest['request_id']).toBe('string')
    const jobWaits = server?.calls.filter((call) => call.operation === 'job_wait') ?? []
    expect(jobWaits[0]?.request).toEqual({ id: 'import-job-1', timeout_ms: expect.any(Number) })
    const exportRequest = operationCall(server, 'project_export_target')?.request ?? {}
    expect(exportRequest['state']).toBe(FAKE_PSD2LIVE_STATE)
    expect(exportRequest['target']).toBe('moc3')
    expect(exportRequest['project_id']).toBeUndefined()
    expect(String(exportRequest['output_directory'])).toBe(join(result.evidence.runDir, 'export'))
    expect(typeof exportRequest['request_id']).toBe('string')
    expect(jobWaits[1]?.request['id']).toBe('export-job-1')
    expect(result.evidence.rigStateHash).toBe(sha256Hex(JSON.stringify(RIG_STATE)))
    expect(result.evidence.reportedFiles).toEqual(['model/model3.json', 'model/texture_00.png'])
    expect(result.evidence.binderState).toBe(FAKE_PSD2LIVE_STATE)
  })

  it('fails closed when the imported workspace state is not a string', async () => {
    const spawner = createFakeSpawner({
      handleCall: ({ call }) => {
        if (call.operation === 'job_wait' && call.request['id'] === 'import-job-1') {
          return {
            kind: 'payload',
            payload: {
              ok: true,
              operation: 'job_wait',
              data: {
                id: 'import-job-1',
                status: 'completed',
                terminal: true,
                result: { project_id: 'project-fake', state: { schema: 'psd2live-state/1' } }
              }
            }
          }
        }
        return undefined
      }
    })
    const manager = managerWith(spawner, { PSD2LIVE_DIR: '/fake/psd2live' })
    const binder = createPsd2LiveBinder({ workers: manager })
    const workDir = await tempWorkDir()

    const error = expectBinderError(await buildAndCatch(binder, workDir, new AbortController().signal))

    expect(error.code).toBe('LIVE2D_BINDER_FAILED')
    expect(error.details).toMatchObject({ step: 'import', reason: 'workspace_state_invalid' })
    expect(evidenceOf(error).phases.at(-1)).toMatchObject({ step: 'import', status: 'failed' })
    expect(callNames(spawner.spawned[0]?.server)).toEqual([
      'workspace_inspect',
      'project_import_psd',
      'job_wait'
    ])
  })

  it('fails closed when the import job omits the workspace state', async () => {
    const spawner = createFakeSpawner({
      handleCall: ({ call }) => {
        if (call.operation === 'job_wait' && call.request['id'] === 'import-job-1') {
          return {
            kind: 'payload',
            payload: {
              ok: true,
              operation: 'job_wait',
              data: {
                id: 'import-job-1',
                status: 'completed',
                terminal: true,
                result: { project_id: 'project-fake' }
              }
            }
          }
        }
        return undefined
      }
    })
    const manager = managerWith(spawner, { PSD2LIVE_DIR: '/fake/psd2live' })
    const binder = createPsd2LiveBinder({ workers: manager })
    const workDir = await tempWorkDir()

    const error = expectBinderError(await buildAndCatch(binder, workDir, new AbortController().signal))

    expect(error.code).toBe('LIVE2D_BINDER_FAILED')
    expect(error.details).toMatchObject({ step: 'import', reason: 'workspace_state_invalid' })
    expect(evidenceOf(error).phases.at(-1)).toMatchObject({ step: 'import', status: 'failed' })
  })

  it('honors an explicit export target override', async () => {
    const spawner = createFakeSpawner()
    const manager = managerWith(spawner, { PSD2LIVE_DIR: '/fake/psd2live' })
    const binder = createPsd2LiveBinder({ workers: manager, target: 'cmo3' })
    const workDir = await tempWorkDir()

    await binder.build({
      psdBytes: PSD_BYTES,
      rigState: RIG_STATE,
      workDir,
      signal: new AbortController().signal
    })

    expect(operationCall(spawner.spawned[0]?.server, 'project_export_target')?.request['target']).toBe('cmo3')
  })

  it('uses PSD2LIVE_TARGET when no explicit target is provided', async () => {
    vi.stubEnv('PSD2LIVE_TARGET', 'web')
    const spawner = createFakeSpawner()
    const manager = managerWith(spawner, { PSD2LIVE_DIR: '/fake/psd2live' })
    const binder = createPsd2LiveBinder({ workers: manager })
    const workDir = await tempWorkDir()

    await binder.build({
      psdBytes: PSD_BYTES,
      rigState: RIG_STATE,
      workDir,
      signal: new AbortController().signal
    })

    expect(operationCall(spawner.spawned[0]?.server, 'project_export_target')?.request['target']).toBe('web')
  })

  it('maps an export job that never finishes to LIVE2D_BINDER_TIMEOUT', async () => {
    const spawner = createFakeSpawner({ exportJobStatus: 'running' })
    const clock = new FakeClock(0)
    const manager = managerWith(spawner, { PSD2LIVE_DIR: '/fake/psd2live' }, { clock })
    const binder = createPsd2LiveBinder({
      workers: manager,
      clock,
      now: () => clock.now(),
      sleep: async (ms) => {
        clock.advance(ms)
      },
      jobTimeoutMs: 1_000,
      pollIntervalMs: 250,
      maxWaitSliceMs: 250,
      callTimeoutMs: 5_000
    })
    const workDir = await tempWorkDir()

    const error = expectBinderError(await buildAndCatch(binder, workDir, new AbortController().signal))

    expect(error.code).toBe('LIVE2D_BINDER_TIMEOUT')
    expect(error.details).toMatchObject({ step: 'wait', timeoutMs: 1_000 })
    expect(evidenceOf(error).phases.at(-1)).toMatchObject({ step: 'wait', status: 'failed' })
  })

  it('cancels an in-flight job wait through the caller abort signal', async () => {
    let waits = 0
    const spawner = createFakeSpawner({
      handleCall: ({ call }) => {
        if (call.operation !== 'job_wait') return undefined
        waits += 1
        return waits === 1 ? { kind: 'hang' } : undefined
      }
    })
    const manager = managerWith(spawner, { PSD2LIVE_DIR: '/fake/psd2live' })
    const binder = createPsd2LiveBinder({ workers: manager })
    const workDir = await tempWorkDir()
    const controller = new AbortController()

    const pending = buildAndCatch(binder, workDir, controller.signal)
    await spawner.spawned[0]?.server.waitForCall('job_wait')
    controller.abort()
    const error = expectBinderError(await pending)

    expect(error.code).toBe('LIVE2D_BINDER_CANCELLED')
    expect(error.details).toMatchObject({ step: 'import' })
  })

  it('attributes authentication failure to binder unavailable without spawning a worker', async () => {
    const server = await startFakePsd2Live({ token: 'correct-token' })
    cleanups.push(() => server.close())
    let spawnCalls = 0
    const manager = new Psd2LiveWorkerManager({
      env: { NODE_ENV: 'development', AGENT2LIVE_ALLOW_EXTERNAL_MCP: '1' },
      spawn: async () => {
        spawnCalls += 1
        throw new Error('unexpected spawn')
      },
      idleTimeoutMs: 0
    })
    cleanups.push(() => manager.close())
    const binder = createPsd2LiveBinder({
      workers: manager,
      workerConfig: { externalMcpUrl: server.url, externalMcpToken: 'wrong-token' }
    })
    const workDir = await tempWorkDir()

    const error = expectBinderError(await buildAndCatch(binder, workDir, new AbortController().signal))

    expect(error.code).toBe('LIVE2D_BINDER_UNAVAILABLE')
    expect(error.details).toMatchObject({ reason: 'auth_failed' })
    expect(spawnCalls).toBe(0)
    expect(server.calls).toHaveLength(0)
  })

  it('rejects malformed tool results without retrying the operation', async () => {
    const spawner = createFakeSpawner({
      handleCall: ({ call }) =>
        call.operation === 'project_import_psd' ? { kind: 'text', text: 'not-json' } : undefined
    })
    const manager = managerWith(spawner, { PSD2LIVE_DIR: '/fake/psd2live' })
    const binder = createPsd2LiveBinder({ workers: manager })
    const workDir = await tempWorkDir()

    const error = expectBinderError(await buildAndCatch(binder, workDir, new AbortController().signal))

    expect(error.code).toBe('LIVE2D_BINDER_FAILED')
    expect(error.details).toMatchObject({ step: 'import', reason: 'malformed_result' })
    expect(callNames(spawner.spawned[0]?.server)).toEqual(['workspace_inspect', 'project_import_psd'])
  })

  it('attributes a worker process exit during the job wait to the exit, not to the request', async () => {
    let waits = 0
    const spawner = createFakeSpawner({
      handleCall: ({ call }) => {
        if (call.operation !== 'job_wait') return undefined
        waits += 1
        return waits === 2 ? { kind: 'crash' } : undefined
      }
    })
    const manager = managerWith(spawner, { PSD2LIVE_DIR: '/fake/psd2live' })
    const binder = createPsd2LiveBinder({ workers: manager })
    const workDir = await tempWorkDir()

    const error = expectBinderError(await buildAndCatch(binder, workDir, new AbortController().signal))

    expect(error.code).toBe('LIVE2D_BINDER_FAILED')
    expect(error.details).toMatchObject({ step: 'wait', reason: 'process_exit' })
    expect(evidenceOf(error).processExited).toBe(true)
  })

  it('preserves partial artifacts and never retries a failed export job', async () => {
    const spawner = createFakeSpawner({ exportJobStatus: 'failed' })
    const manager = managerWith(spawner, { PSD2LIVE_DIR: '/fake/psd2live' })
    const binder = createPsd2LiveBinder({ workers: manager })
    const workDir = await tempWorkDir()

    const error = expectBinderError(await buildAndCatch(binder, workDir, new AbortController().signal))

    expect(error.code).toBe('LIVE2D_BINDER_FAILED')
    expect(error.details).toMatchObject({ step: 'wait', reason: 'job_psd2live_export_failed' })
    expect(evidenceOf(error).partialFiles.map((file) => file.relativePath)).toEqual([
      'model/model3.json',
      'model/texture_00.png'
    ])
    const names = callNames(spawner.spawned[0]?.server)
    expect(names.filter((name) => name === 'project_import_psd')).toHaveLength(1)
    expect(names.filter((name) => name === 'project_export_target')).toHaveLength(1)
    expect(names).toHaveLength(5)
  })

  it('does not poll the export job again after a terminal success', async () => {
    const spawner = createFakeSpawner()
    const manager = managerWith(spawner, { PSD2LIVE_DIR: '/fake/psd2live' })
    const binder = createPsd2LiveBinder({ workers: manager })
    const workDir = await tempWorkDir()

    const result: BinderResult = await binder.build({
      psdBytes: PSD_BYTES,
      rigState: RIG_STATE,
      workDir,
      signal: new AbortController().signal
    })

    const jobWaits = spawner.spawned[0]?.server.calls.filter((call) => call.operation === 'job_wait') ?? []
    expect(jobWaits).toHaveLength(2)
    expect(result.files).toHaveLength(2)
  })
})

describe('psd2live worker manager', () => {
  it('reuses one app-managed worker, stops it after idle and never reuses a run directory', async () => {
    const spawner = createFakeSpawner()
    const { timers, api } = createManualTimers()
    const manager = managerWith(
      spawner,
      {},
      { timers: api, idleTimeoutMs: 500, tokenFactory: counter('token'), idFactory: counter('run') }
    )
    const workDir = await tempWorkDir()
    const config = { psd2liveDir: '/fake/psd2live', workDir }

    const first = await manager.ensure(config)
    const second = await manager.ensure(config)
    expect(spawner.spawned).toHaveLength(1)
    expect(first.runDir).not.toBe(second.runDir)
    expect(first.token).toBe('token-1')

    await first.release()
    expect(spawner.spawned[0]?.child.killed).toBe(false)
    await second.release()
    const idleTimer = timers.find((timer) => !timer.cleared)
    expect(idleTimer).toBeDefined()
    idleTimer?.callback()
    expect(spawner.spawned[0]?.child.killed).toBe(true)

    const third = await manager.ensure(config)
    expect(spawner.spawned).toHaveLength(2)
    expect(third.token).not.toBe(first.token)
    expect(third.runDir).not.toBe(first.runDir)

    await third.release()
    await manager.close()
    expect(spawner.spawned[1]?.child.killed).toBe(true)
  })

  it('prefers an app-managed worker over explicit external MCP configuration', async () => {
    const spawner = createFakeSpawner()
    const manager = managerWith(spawner, { PSD2LIVE_DIR: '/fake/psd2live' })
    const workDir = await tempWorkDir()

    const lease = await manager.ensure({
      externalMcpUrl: 'http://127.0.0.1:23871/mcp',
      externalMcpToken: 'external-token',
      workDir
    })

    expect(spawner.spawned).toHaveLength(1)
    expect(lease.url).toBe(spawner.spawned[0]?.server.url)
    expect(lease.token).toBe('token-1')
    expect(lease.token).not.toBe('external-token')
    await lease.release()
  })

  it('uses an explicit external endpoint only with the explicit flag', async () => {
    const workDir = await tempWorkDir()
    const external = {
      externalMcpUrl: 'http://127.0.0.1:23871/mcp',
      externalMcpToken: 'external-token',
      workDir
    }
    const spawning = (): never => {
      throw new Error('unexpected spawn')
    }

    const development = new Psd2LiveWorkerManager({
      env: { NODE_ENV: 'development' },
      spawn: spawning
    })
    cleanups.push(() => development.close())
    await expect(development.ensure(external)).rejects.toMatchObject({
      code: 'LIVE2D_BINDER_UNAVAILABLE',
      details: { reason: 'external_mcp_not_allowed' }
    })

    const unset = new Psd2LiveWorkerManager({ env: {}, spawn: spawning })
    cleanups.push(() => unset.close())
    await expect(unset.ensure(external)).rejects.toMatchObject({
      code: 'LIVE2D_BINDER_UNAVAILABLE',
      details: { reason: 'external_mcp_not_allowed' }
    })

    const flagged = new Psd2LiveWorkerManager({
      env: { NODE_ENV: 'development', AGENT2LIVE_ALLOW_EXTERNAL_MCP: '1' },
      spawn: spawning
    })
    cleanups.push(() => flagged.close())
    const flaggedLease = await flagged.ensure(external)
    expect(flaggedLease.url).toBe(external.externalMcpUrl)
    await flaggedLease.release()

    const injected = new Psd2LiveWorkerManager({ env: { NODE_ENV: 'production' }, spawn: spawning })
    cleanups.push(() => injected.close())
    const injectedLease = await injected.ensure({ ...external, allowExternalMcp: true })
    expect(injectedLease.url).toBe(external.externalMcpUrl)
    await injectedLease.release()

    const packaged = new Psd2LiveWorkerManager({
      env: {
        NODE_ENV: 'development',
        AGENT2LIVE_PACKAGED: '1',
        AGENT2LIVE_ALLOW_EXTERNAL_MCP: '1'
      },
      spawn: spawning
    })
    cleanups.push(() => packaged.close())
    await expect(packaged.ensure({ ...external, allowExternalMcp: true })).rejects.toMatchObject({
      code: 'LIVE2D_BINDER_UNAVAILABLE',
      details: { reason: 'external_mcp_not_allowed' }
    })
  })

  it('closes every managed worker and allows a fresh worker after shutdown', async () => {
    const spawner = createFakeSpawner()
    const manager = managerWith(spawner, { PSD2LIVE_DIR: '/fake/psd2live' }, { idleTimeoutMs: 60_000 })
    const workDir = await tempWorkDir()
    const config = { psd2liveDir: '/fake/psd2live', workDir }

    const first = await manager.ensure(config)
    await manager.close()
    expect(spawner.spawned[0]?.child.killed).toBe(true)

    const second = await manager.ensure(config)
    expect(spawner.spawned).toHaveLength(2)
    expect(second.runDir).not.toBe(first.runDir)
    await manager.close()
    expect(spawner.spawned[1]?.child.killed).toBe(true)
  })

  it('reports LIVE2D_BINDER_UNAVAILABLE when no binder is configured', async () => {
    const manager = new Psd2LiveWorkerManager({ env: {}, spawn: () => Promise.reject(new Error('unused')) })
    cleanups.push(() => manager.close())
    const workDir = await tempWorkDir()

    await expect(manager.ensure({ workDir })).rejects.toMatchObject({
      code: 'LIVE2D_BINDER_UNAVAILABLE',
      details: { reason: 'psd2live_dir_missing' }
    })
  })
})

describe('binder work directory isolation', () => {
  it('writes the source PSD into the run directory and removes nothing before evidence is collected', async () => {
    const spawner = createFakeSpawner()
    const manager = managerWith(spawner, { PSD2LIVE_DIR: '/fake/psd2live' })
    const binder = createPsd2LiveBinder({ workers: manager })
    const workDir = await tempWorkDir()

    const result = await binder.build({
      psdBytes: PSD_BYTES,
      rigState: RIG_STATE,
      workDir,
      signal: new AbortController().signal
    })

    expect(result.evidence.runDir.startsWith(workDir)).toBe(true)
    expect(await readFile(join(result.evidence.runDir, 'input.psd'))).toEqual(Buffer.from(PSD_BYTES))
  })
})
