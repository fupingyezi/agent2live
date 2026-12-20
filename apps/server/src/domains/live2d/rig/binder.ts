import { createHash } from 'node:crypto'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { AppError } from '../../../platform/errors'
import { systemClock, type Clock } from '../../../platform/services/clock'
import { connectPsd2Live, type Psd2LiveClient } from './psd2live-client'
import type { BinderWorkerConfig, BinderWorkerLease } from './worker-manager'

/** PSD2Live 的 Cubism 运行时导出目标；目标只决定产物格式，不携带 Cubism 版本。 */
export const PSD2LIVE_DEFAULT_TARGET = 'moc3'

const PSD2LIVE_TARGET_ENV = 'PSD2LIVE_TARGET'

function targetFromEnv(env: NodeJS.ProcessEnv): string | undefined {
  const value = env[PSD2LIVE_TARGET_ENV]?.trim()
  return value === undefined || value.length === 0 ? undefined : value
}

const DEFAULT_CALL_TIMEOUT_MS = 60_000

const DEFAULT_JOB_TIMEOUT_MS = 10 * 60_000

const DEFAULT_MAX_WAIT_SLICE_MS = 10_000

const DEFAULT_POLL_INTERVAL_MS = 1_000

export interface BinderBuildRequest {
  psdBytes: Uint8Array
  archive?: boolean
  rigState: Record<string, unknown>
  workDir: string
  signal: AbortSignal
}

export interface BinderFile {
  /** 相对导出目录的 POSIX 路径。 */
  relativePath: string
  bytes: Uint8Array
  sha256: string
}

export interface BinderFileDescriptor {
  relativePath: string
  sizeBytes: number
  sha256: string
}

export type BinderPhaseStep = 'worker' | 'connect' | 'import' | 'export' | 'wait' | 'collect'

export interface BinderEvidencePhase {
  step: BinderPhaseStep
  status: 'ok' | 'failed'
  durationMs: number
  code?: string
  reason?: string
}

export interface BinderEvidence {
  runDir: string
  psdPath: string
  exportDir: string
  target: string
  serverName: string | null
  binderVersion: string | null
  importJobId: string | null
  exportJobId: string | null
  projectId: string | null
  phases: BinderEvidencePhase[]
  files: BinderFileDescriptor[]
  partialFiles: BinderFileDescriptor[]
  /** 导出任务自报的文件列表；目录扫描仍是产物集合的权威来源。 */
  reportedFiles: string[]
  /** 导出使用 PSD2Live 导入的工作区；本地绑定输入以 hash 保留供复核。 */
  rigStateHash: string
  binderState: unknown
  processExited: boolean
  startedAt: number
  finishedAt: number | null
}

export interface BinderResult {
  files: BinderFile[]
  binderVersion: string
  providerVersion?: string
  evidence: BinderEvidence
  durationMs: number
}

export interface BinderAdapter {
  build(request: BinderBuildRequest): Promise<BinderResult>
}

export type BinderErrorCode =
  | 'LIVE2D_BINDER_UNAVAILABLE'
  | 'LIVE2D_BINDER_FAILED'
  | 'LIVE2D_BINDER_TIMEOUT'
  | 'LIVE2D_BINDER_CANCELLED'

/** 构建失败时同时携带归因证据；证据不进入 ProblemDetails，由构建任务单独保存。 */
export class BinderBuildError extends AppError {
  constructor(
    code: BinderErrorCode,
    details: Record<string, unknown>,
    readonly evidence: BinderEvidence
  ) {
    super(code, details)
    this.name = 'BinderBuildError'
  }
}

export interface Psd2LiveBinderOptions {
  workers: { ensure(config: BinderWorkerConfig): Promise<BinderWorkerLease> }
  workerConfig?: Omit<BinderWorkerConfig, 'workDir'>
  connect?: (lease: BinderWorkerLease) => Promise<Psd2LiveClient>
  clock?: Clock
  idFactory?: () => string
  target?: string
  callTimeoutMs?: number
  jobTimeoutMs?: number
  maxWaitSliceMs?: number
  pollIntervalMs?: number
  now?: () => number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
}

interface NormalizedBinderError {
  code: BinderErrorCode
  details: Record<string, unknown>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function positiveInt(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isInteger(value) || value <= 0) return fallback
  return value
}

function bound(value: string, max: number): string {
  const compact = value.replace(/\s+/g, ' ').trim()
  return (compact.length === 0 ? 'unknown' : compact).slice(0, max)
}

function safeReason(error: unknown): string {
  const raw =
    error instanceof Error ? error.message : typeof error === 'string' ? error : 'unknown binder error'
  const redacted = raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/([?&](?:token|access_token)=)[^&\s]+/gi, '$1[REDACTED]')
  return bound(redacted, 120)
}

function errorCodeOf(error: unknown): string | null {
  if (error instanceof AppError) return error.code
  return null
}

function errorReasonOf(error: unknown): string {
  if (error instanceof AppError && typeof error.details['reason'] === 'string') {
    return bound(error.details['reason'], 200)
  }
  return safeReason(error)
}

function binderFailed(step: BinderPhaseStep, reason: string): AppError {
  return new AppError('LIVE2D_BINDER_FAILED', { step, reason: bound(reason, 200) })
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error('ABORTED'))
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const onAbort = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      reject(new Error('ABORTED'))
    }
    timer = setTimeout(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      },
      Math.max(0, ms)
    )
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function hashRigState(rigState: unknown): string {
  return sha256(Buffer.from(JSON.stringify(rigState) ?? 'null', 'utf8'))
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
}

async function walkFiles(root: string): Promise<string[]> {
  const found: string[] = []
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true })
    for (const entry of entries) {
      const full = join(dir, entry.name)
      if (entry.isDirectory()) await walk(full)
      else if (entry.isFile()) found.push(full)
    }
  }
  await walk(root)
  found.sort()
  return found
}

async function collectFiles(root: string): Promise<BinderFile[]> {
  const files: BinderFile[] = []
  for (const path of await walkFiles(root)) {
    const bytes = new Uint8Array(await readFile(path))
    files.push({
      relativePath: relative(root, path).split(sep).join('/'),
      bytes,
      sha256: sha256(bytes)
    })
  }
  return files
}

async function collectDescriptors(root: string): Promise<BinderFileDescriptor[]> {
  if (root.length === 0) return []
  try {
    return (await collectFiles(root)).map((file) => ({
      relativePath: file.relativePath,
      sizeBytes: file.bytes.byteLength,
      sha256: file.sha256
    }))
  } catch {
    return []
  }
}

function normalizeBinderError(
  error: unknown,
  step: BinderPhaseStep,
  signal: AbortSignal,
  lease: BinderWorkerLease | null,
  jobTimeoutMs: number
): NormalizedBinderError {
  if (signal.aborted) return { code: 'LIVE2D_BINDER_CANCELLED', details: { step } }
  if (error instanceof AppError) {
    switch (error.code) {
      case 'LIVE2D_BINDER_CANCELLED':
        return { code: 'LIVE2D_BINDER_CANCELLED', details: { step } }
      case 'LIVE2D_BINDER_TIMEOUT': {
        const timeoutMs =
          typeof error.details['timeoutMs'] === 'number' ? error.details['timeoutMs'] : jobTimeoutMs
        return { code: 'LIVE2D_BINDER_TIMEOUT', details: { step, timeoutMs } }
      }
      case 'LIVE2D_BINDER_UNAVAILABLE': {
        const reason =
          typeof error.details['reason'] === 'string' ? bound(error.details['reason'], 200) : null
        return {
          code: 'LIVE2D_BINDER_UNAVAILABLE',
          details: reason === null ? {} : { reason }
        }
      }
      case 'LIVE2D_BINDER_FAILED': {
        const reason = lease?.exited() === true ? 'process_exit' : errorReasonOf(error)
        return { code: 'LIVE2D_BINDER_FAILED', details: { step, reason: bound(reason, 200) } }
      }
      default:
        break
    }
  }
  if (lease?.exited() === true) {
    return { code: 'LIVE2D_BINDER_FAILED', details: { step, reason: 'process_exit' } }
  }
  return { code: 'LIVE2D_BINDER_FAILED', details: { step, reason: safeReason(error) } }
}

/**
 * 每次构建独占一个运行目录：输入 PSD、导出目录和证据都落在目录内，
 * 构建之间不共享中间文件。失败时目录保留，供上层归档部分产物。
 */
export function createPsd2LiveBinder(options: Psd2LiveBinderOptions): BinderAdapter {
  const clock = options.clock ?? systemClock
  const now = options.now ?? (() => clock.now())
  const sleep = options.sleep ?? abortableSleep
  const callTimeoutMs = positiveInt(options.callTimeoutMs, DEFAULT_CALL_TIMEOUT_MS)
  const jobTimeoutMs = positiveInt(options.jobTimeoutMs, DEFAULT_JOB_TIMEOUT_MS)
  const maxWaitSliceMs = positiveInt(options.maxWaitSliceMs, DEFAULT_MAX_WAIT_SLICE_MS)
  const pollIntervalMs = positiveInt(options.pollIntervalMs, DEFAULT_POLL_INTERVAL_MS)
  const target = options.target ?? targetFromEnv(process.env) ?? PSD2LIVE_DEFAULT_TARGET
  const connect =
    options.connect ??
    ((lease: BinderWorkerLease) =>
      connectPsd2Live({
        url: lease.url,
        token: lease.token,
        ...(options.idFactory === undefined ? {} : { idFactory: options.idFactory })
      }))

  return {
    async build(request: BinderBuildRequest): Promise<BinderResult> {
      const startedAt = now()
      const evidence: BinderEvidence = {
        runDir: '',
        psdPath: '',
        exportDir: '',
        target,
        serverName: null,
        binderVersion: null,
        importJobId: null,
        exportJobId: null,
        projectId: null,
        phases: [],
        files: [],
        partialFiles: [],
        reportedFiles: [],
        rigStateHash: hashRigState(request.rigState),
        binderState: null,
        processExited: false,
        startedAt,
        finishedAt: null
      }
      let lease: BinderWorkerLease | null = null
      let client: Psd2LiveClient | null = null
      let step: BinderPhaseStep = 'worker'
      const phase = async <T>(name: BinderPhaseStep, action: () => Promise<T>): Promise<T> => {
        step = name
        const phaseStart = now()
        try {
          const value = await action()
          evidence.phases.push({
            step: name,
            status: 'ok',
            durationMs: Math.max(0, now() - phaseStart)
          })
          return value
        } catch (error) {
          evidence.phases.push({
            step: name,
            status: 'failed',
            durationMs: Math.max(0, now() - phaseStart),
            code: errorCodeOf(error) ?? 'SYS_INTERNAL',
            reason: errorReasonOf(error)
          })
          throw error
        }
      }

      try {
        if (request.signal.aborted) {
          throw new AppError('LIVE2D_BINDER_CANCELLED', { step: 'worker' })
        }
        if (!(request.psdBytes instanceof Uint8Array) || request.psdBytes.byteLength === 0) {
          throw binderFailed('worker', 'empty_psd')
        }
        if (!isRecord(request.rigState)) throw binderFailed('worker', 'invalid_rig_state')

        const acquired = await phase('worker', async () => {
          const worker = await options.workers.ensure({
            ...(options.workerConfig ?? {}),
            workDir: request.workDir
          })
          evidence.runDir = worker.runDir
          evidence.psdPath = join(worker.runDir, inputFilename(request))
          evidence.exportDir = join(worker.runDir, 'export')
          await writeFile(evidence.psdPath, request.psdBytes)
          await mkdir(evidence.exportDir, { recursive: true })
          return worker
        })
        lease = acquired

        const connected = await phase('connect', () => connect(acquired))
        client = connected
        const info = connected.serverInfo()
        const serverName = info.name.length === 0 ? null : info.name
        const binderVersion = `psd2live@${info.version.length === 0 ? 'unknown' : info.version}`
        evidence.serverName = serverName
        evidence.binderVersion = binderVersion

        const imported = await phase('import', () =>
          connected.importPsd(
            { path: evidence.psdPath, discardUnsaved: true, archive: request.archive === true },
            {
              signal: request.signal,
              timeoutMs: callTimeoutMs,
              waitTimeoutMs: jobTimeoutMs,
              callTimeoutMs,
              maxWaitSliceMs,
              pollIntervalMs,
              now,
              sleep
            }
          )
        )
        if (typeof imported.state !== 'string' || imported.state.length === 0) {
          throw binderFailed('import', 'workspace_state_invalid')
        }
        evidence.importJobId = imported.importJobId ?? null
        evidence.projectId = imported.projectId
        evidence.binderState = imported.state

        // 有绑定工程时直接从冻结归档导出，旧版纯 PSD 构建仍允许首次导入。
        const exported = await phase('export', () =>
          connected.exportTarget(
            {
              state: imported.state,
              target,
              outputDirectory: evidence.exportDir
            },
            { signal: request.signal, timeoutMs: callTimeoutMs }
          )
        )
        evidence.exportJobId = exported.jobId

        const exportResult = await phase('wait', () =>
          connected.waitForJob(exported.jobId, {
            signal: request.signal,
            timeoutMs: jobTimeoutMs,
            callTimeoutMs,
            maxWaitSliceMs,
            pollIntervalMs,
            now,
            sleep
          })
        )
        evidence.reportedFiles = stringList(exportResult['files']).map((file) => file.replace(/\\/g, '/'))

        const files = await phase('collect', async () => {
          const collected = await collectFiles(evidence.exportDir)
          const collectedPaths = new Set(collected.map((file) => file.relativePath))
          if (evidence.reportedFiles.some((file) => !collectedPaths.has(file))) {
            throw binderFailed('collect', 'reported_file_missing')
          }
          return collected
        })
        evidence.files = files.map((file) => ({
          relativePath: file.relativePath,
          sizeBytes: file.bytes.byteLength,
          sha256: file.sha256
        }))
        evidence.finishedAt = now()
        return {
          files,
          binderVersion,
          ...(serverName === null ? {} : { providerVersion: serverName }),
          evidence,
          durationMs: Math.max(0, evidence.finishedAt - startedAt)
        }
      } catch (error) {
        evidence.processExited = lease?.exited() === true
        evidence.finishedAt = now()
        evidence.partialFiles = await collectDescriptors(evidence.exportDir)
        const normalized = normalizeBinderError(error, step, request.signal, lease, jobTimeoutMs)
        throw new BinderBuildError(normalized.code, normalized.details, evidence)
      } finally {
        if (client !== null) await client.close().catch(() => undefined)
        if (lease !== null) await lease.release().catch(() => undefined)
      }
    }
  }
}

function inputFilename(request: BinderBuildRequest) {
  return request.archive ? 'input.psd2live' : 'input.psd'
}
