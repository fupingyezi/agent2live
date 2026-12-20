import { spawn as spawnChild } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { startPrivateWorker } from './private-worker'
import { AppError } from '../../../platform/errors'
import { systemClock, type Clock } from '../../../platform/services/clock'

const DEFAULT_IDLE_TIMEOUT_MS = 60_000

const DEFAULT_READY_TIMEOUT_MS = 30_000

const DEFAULT_READY_POLL_MS = 100

const PROBE_TIMEOUT_MS = 2_000

const KILL_GRACE_MS = 2_000

export interface BinderWorkerConfig {
  isolated?: boolean
  signal?: AbortSignal
  /** 覆盖 PSD2LIVE_DIR；设置后总是由应用启动并管理进程。 */
  psd2liveDir?: string | null
  /** 仅显式允许时使用的显式外部 MCP 端点。 */
  externalMcpUrl?: string | null
  externalMcpToken?: string | null
  /** 调用方显式允许外部端点（例如隔离测试装配）；打包模式仍然拒绝。 */
  allowExternalMcp?: boolean
  /** 本次构建的父目录；管理器在其中创建唯一运行目录。 */
  workDir: string
}

export interface BinderWorkerLease {
  url: string
  token: string
  /** 本次获取独占的运行目录，同一构建不会复用它。 */
  runDir: string
  release(): Promise<void>
  /** 本地进程已退出时返回 true；外部端点没有本地进程。 */
  exited(): boolean
}

export interface Psd2LiveWorkerProcess {
  readonly exited: boolean
  kill(): void
  onExit(listener: () => void): void
}

export interface Psd2LiveSpawnInput {
  command: string
  args: string[]
  cwd: string
  env: Record<string, string>
}

export interface Psd2LiveSpawnResult {
  process: Psd2LiveWorkerProcess
  /** 启动器实际使用的地址；省略时按端口推导默认 MCP URL。 */
  url?: string
}

export type Psd2LiveSpawner = (
  input: Psd2LiveSpawnInput
) => Psd2LiveSpawnResult | Promise<Psd2LiveSpawnResult>

export interface WorkerTimers {
  setTimeout(callback: () => void, delayMs: number): unknown
  clearTimeout(handle: unknown): void
}

export interface Psd2LiveWorkerLogger {
  warn(event: string, fields: Record<string, string | number | boolean | null>): void
}

export interface Psd2LiveWorkerManagerOptions {
  env?: NodeJS.ProcessEnv
  clock?: Clock
  spawn?: Psd2LiveSpawner
  fetch?: typeof fetch
  tokenFactory?: () => string
  idFactory?: () => string
  timers?: WorkerTimers
  sleep?: (ms: number) => Promise<void>
  idleTimeoutMs?: number
  readyTimeoutMs?: number
  readyPollMs?: number
  logger?: Psd2LiveWorkerLogger
}

interface ManagedWorker {
  key: string
  url: string
  token: string
  process: Psd2LiveWorkerProcess
  leases: number
  exited: boolean
  idleTimer: unknown
  hasIdleTimer: boolean
}

interface ManagedResolution {
  kind: 'managed'
  dir: string
}

interface ExternalResolution {
  kind: 'external'
  url: string
  token: string
}

type WorkerResolution = ManagedResolution | ExternalResolution

function text(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length === 0 ? null : trimmed
}

function unavailable(reason: string): AppError {
  return new AppError('LIVE2D_BINDER_UNAVAILABLE', { reason: reason.slice(0, 200) })
}

function workDirError(reason: string): AppError {
  return new AppError('LIVE2D_BINDER_FAILED', { step: 'worker', reason })
}

function defaultSpawn(input: Psd2LiveSpawnInput): Psd2LiveSpawnResult {
  const child = spawnChild(input.command, input.args, {
    cwd: input.cwd,
    env: input.env,
    stdio: 'ignore'
  })
  const listeners = new Set<() => void>()
  let exited = false
  const markExit = (): void => {
    if (exited) return
    exited = true
    for (const listener of listeners) listener()
  }
  // 启动失败只产生 error 事件而没有 exit；两者都按进程结束处理，避免未处理事件。
  child.once('exit', markExit)
  child.once('error', markExit)
  return {
    process: {
      get exited() {
        return exited
      },
      kill() {
        if (exited) return
        child.kill('SIGTERM')
        const timer = setTimeout(() => {
          if (!exited) child.kill('SIGKILL')
        }, KILL_GRACE_MS)
        timer.unref()
      },
      onExit(listener) {
        if (exited) {
          listener()
          return
        }
        listeners.add(listener)
      }
    }
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, Math.max(0, ms))
  })
}

function parseLauncherArgs(raw: string | null): string[] {
  if (raw === null) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    throw unavailable('invalid_launcher_args')
  }
  if (!Array.isArray(parsed) || !parsed.every((value) => typeof value === 'string')) {
    throw unavailable('invalid_launcher_args')
  }
  return parsed as string[]
}

function parsePort(raw: string | null): number {
  if (raw === null) return 20_000 + Math.floor(Math.random() * 20_000)
  const port = Number.parseInt(raw, 10)
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) throw unavailable('invalid_launcher_port')
  return port
}

/**
 * 管理 PSD2Live 的本地 MCP 进程。同一目录的并发构建共享一个进程，每个构建
 * 仍拿到独立运行目录与独立租约；最后一个租约释放后进程按空闲上限回收。
 */
export class Psd2LiveWorkerManager {
  private readonly env: NodeJS.ProcessEnv
  private readonly clock: Clock
  private readonly spawnWorker: Psd2LiveSpawner
  private readonly fetchImpl: typeof fetch
  private readonly tokenFactory: () => string
  private readonly idFactory: () => string
  private readonly timers: WorkerTimers
  private readonly sleep: (ms: number) => Promise<void>
  private readonly idleTimeoutMs: number
  private readonly readyTimeoutMs: number
  private readonly readyPollMs: number
  private readonly logger: Psd2LiveWorkerLogger | undefined
  private readonly workers = new Map<string, ManagedWorker>()
  private readonly privateWorkers = new Set<AbortController>()
  private readonly pending = new Map<string, Promise<ManagedWorker>>()

  constructor(options: Psd2LiveWorkerManagerOptions = {}) {
    this.env = options.env ?? process.env
    this.clock = options.clock ?? systemClock
    this.spawnWorker = options.spawn ?? defaultSpawn
    this.fetchImpl = options.fetch ?? globalThis.fetch
    this.tokenFactory = options.tokenFactory ?? (() => randomBytes(32).toString('base64url'))
    this.idFactory = options.idFactory ?? (() => randomUUID())
    this.timers = options.timers ?? {
      setTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
    }
    this.sleep = options.sleep ?? defaultSleep
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS
    this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS
    this.readyPollMs = options.readyPollMs ?? DEFAULT_READY_POLL_MS
    this.logger = options.logger
  }

  async ensure(config: BinderWorkerConfig): Promise<BinderWorkerLease> {
    if (config.isolated) {
      const controller = new AbortController()
      this.privateWorkers.add(controller)
      controller.signal.addEventListener('abort', () => this.privateWorkers.delete(controller), {
        once: true
      })
      try {
        return await startPrivateWorker({
          env: this.env,
          runDir: await this.createRunDir(config.workDir),
          token: this.tokenFactory(),
          timeoutMs: this.readyTimeoutMs,
          controller,
          signal: config.signal ?? controller.signal
        })
      } catch (error) {
        controller.abort()
        throw error
      }
    }
    const resolved = this.resolve(config)
    const runDir = await this.createRunDir(config.workDir)
    if (resolved.kind === 'external') {
      return {
        url: resolved.url,
        token: resolved.token,
        runDir,
        release: async () => undefined,
        exited: () => false
      }
    }
    const worker = await this.acquire(resolved.dir, runDir)
    worker.leases += 1
    this.clearIdle(worker)
    let released = false
    return {
      url: worker.url,
      token: worker.token,
      runDir,
      release: async () => {
        if (released) return
        released = true
        worker.leases = Math.max(0, worker.leases - 1)
        if (worker.leases === 0 && !worker.exited && !worker.process.exited) {
          this.scheduleIdle(worker)
        }
      },
      exited: () => worker.exited || worker.process.exited
    }
  }

  async close(): Promise<void> {
    for (const controller of this.privateWorkers) controller.abort()
    const workers = [...this.workers.values()]
    this.workers.clear()
    for (const worker of workers) {
      this.clearIdle(worker)
      worker.process.kill()
    }
  }

  private resolve(config: BinderWorkerConfig): WorkerResolution {
    const dir = text(config.psd2liveDir !== undefined ? config.psd2liveDir : this.env['PSD2LIVE_DIR'])
    const externalUrl = text(
      config.externalMcpUrl !== undefined ? config.externalMcpUrl : this.env['PSD2LIVE_MCP_URL']
    )
    const externalToken = text(
      config.externalMcpToken !== undefined ? config.externalMcpToken : this.env['PSD2LIVE_MCP_TOKEN']
    )
    if (dir !== null) return { kind: 'managed', dir: resolve(dir) }
    if (externalUrl !== null && externalToken !== null) {
      if (!this.externalAllowed(config)) throw unavailable('external_mcp_not_allowed')
      let url: URL
      try {
        url = new URL(externalUrl)
      } catch {
        throw unavailable('invalid_external_url')
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw unavailable('invalid_external_url')
      }
      return { kind: 'external', url: externalUrl, token: externalToken }
    }
    if (externalUrl !== null || externalToken !== null) throw unavailable('external_mcp_incomplete')
    throw unavailable('psd2live_dir_missing')
  }

  /**
   * 外部端点会绕过应用托管的进程生命周期，必须由显式开关启用；
   * 打包应用始终拒绝，避免用户环境里的残留变量把构建指向外部服务。
   */
  private externalAllowed(config: BinderWorkerConfig): boolean {
    if (this.env['AGENT2LIVE_PACKAGED'] === '1') return false
    if (config.allowExternalMcp === true) return true
    return this.env['AGENT2LIVE_ALLOW_EXTERNAL_MCP'] === '1'
  }

  private async createRunDir(workDir: string): Promise<string> {
    const base = text(workDir)
    if (base === null) throw workDirError('work_dir_missing')
    const root = resolve(base)
    await mkdir(root, { recursive: true })
    const runDir = join(root, `run-${this.idFactory()}`)
    try {
      await mkdir(runDir)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      throw workDirError(code === 'EEXIST' ? 'work_dir_collision' : 'work_dir_unavailable')
    }
    return runDir
  }

  private async acquire(dir: string, runDir: string): Promise<ManagedWorker> {
    const pending = this.pending.get(dir)
    if (pending !== undefined) {
      const worker = await pending
      if (worker.exited || worker.process.exited) throw unavailable('process_exit')
      return worker
    }
    const existing = this.workers.get(dir)
    if (existing !== undefined && !existing.exited && !existing.process.exited) return existing
    const creation = this.start(dir, runDir)
    this.pending.set(dir, creation)
    try {
      const worker = await creation
      this.workers.set(dir, worker)
      return worker
    } finally {
      this.pending.delete(dir)
    }
  }

  private async start(dir: string, runDir: string): Promise<ManagedWorker> {
    const token = this.tokenFactory()
    if (token.trim().length === 0) throw unavailable('token_missing')
    const port = parsePort(text(this.env['PSD2LIVE_MCP_PORT']))
    const url = `http://127.0.0.1:${port}/mcp`
    const command =
      text(this.env['PSD2LIVE_MCP_COMMAND']) ??
      join(dir, process.platform === 'win32' ? 'psd2live-mcp.cmd' : 'psd2live-mcp')
    const args = parseLauncherArgs(text(this.env['PSD2LIVE_MCP_ARGS']))
    const env: Record<string, string> = {}
    for (const [key, value] of Object.entries(this.env)) {
      if (value !== undefined) env[key] = value
    }
    env['PSD2LIVE_MCP_TOKEN'] = token
    env['PSD2LIVE_MCP_PORT'] = String(port)
    env['PSD2LIVE_MCP_URL'] = url
    env['PSD2LIVE_PROJECT_DIR'] = dir
    env['PSD2LIVE_WORK_DIR'] = runDir

    let spawned: Psd2LiveSpawnResult
    try {
      spawned = await this.spawnWorker({ command, args, cwd: dir, env })
    } catch {
      throw unavailable('spawn_failed')
    }
    const worker: ManagedWorker = {
      key: dir,
      url: spawned.url ?? url,
      token,
      process: spawned.process,
      leases: 0,
      exited: spawned.process.exited,
      idleTimer: undefined,
      hasIdleTimer: false
    }
    spawned.process.onExit(() => {
      worker.exited = true
      this.clearIdle(worker)
      if (this.workers.get(worker.key) === worker) this.workers.delete(worker.key)
      this.logger?.warn('psd2live.worker.exited', { reason: 'process_exit' })
    })
    if (worker.exited) throw unavailable('process_exit')
    try {
      await this.waitReady(worker)
    } catch (error) {
      worker.exited = true
      spawned.process.kill()
      throw error
    }
    return worker
  }

  private async waitReady(worker: ManagedWorker): Promise<void> {
    const deadline = this.clock.now() + this.readyTimeoutMs
    for (;;) {
      if (worker.exited || worker.process.exited) throw unavailable('process_exit')
      const remaining = deadline - this.clock.now()
      if (remaining <= 0) throw unavailable('startup_timeout')
      try {
        await this.probe(worker)
        return
      } catch {
        if (worker.exited || worker.process.exited) throw unavailable('process_exit')
        const wait = Math.min(this.readyPollMs, Math.max(0, deadline - this.clock.now()))
        if (wait <= 0) throw unavailable('startup_timeout')
        await this.sleep(wait)
      }
    }
  }

  private async probe(worker: ManagedWorker): Promise<void> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS)
    try {
      const response = await this.fetchImpl(worker.url, {
        method: 'GET',
        headers: { authorization: `Bearer ${worker.token}` },
        signal: controller.signal
      })
      // 探针只确认端口已响应；GET 可能是一条长期 SSE 流，不消费正文就结束连接。
      await response.body?.cancel().catch(() => undefined)
    } finally {
      clearTimeout(timer)
    }
  }

  private scheduleIdle(worker: ManagedWorker): void {
    this.clearIdle(worker)
    if (this.idleTimeoutMs <= 0) {
      this.stop(worker)
      return
    }
    worker.idleTimer = this.timers.setTimeout(() => {
      worker.hasIdleTimer = false
      this.stop(worker)
    }, this.idleTimeoutMs)
    worker.hasIdleTimer = true
  }

  private clearIdle(worker: ManagedWorker): void {
    if (!worker.hasIdleTimer) return
    this.timers.clearTimeout(worker.idleTimer)
    worker.hasIdleTimer = false
    worker.idleTimer = undefined
  }

  private stop(worker: ManagedWorker): void {
    if (worker.leases > 0) return
    this.clearIdle(worker)
    if (this.workers.get(worker.key) === worker) this.workers.delete(worker.key)
    worker.process.kill()
  }
}
