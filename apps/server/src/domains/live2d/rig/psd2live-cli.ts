import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { delimiter, join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { AppError } from '../../../platform/errors'
import {
  BinderBuildError,
  createPsd2LiveBinder,
  type BinderAdapter,
  type BinderBuildRequest,
  type BinderErrorCode,
  type BinderEvidence,
  type BinderEvidencePhase,
  type BinderFile,
  type BinderFileDescriptor,
  type BinderPhaseStep,
  type BinderResult
} from './binder'
import type { BinderWorkerConfig, BinderWorkerLease } from './worker-manager'

const execFileAsync = promisify(execFile)

const PSD2LIVE_MAIN_CLASS = 'io.github.psd2live.MainKt'

const PSD2LIVE_CLI_MANIFEST = 'psd2live-cli.json'

const PSD2LIVE_MANIFEST_SCHEMA = 'psd2live-cli/1'

const DEFAULT_MAX_BUFFER = 4096

const BASE_JVM_ARGS = [
  '-Dfile.encoding=UTF-8',
  '-XX:MaxRAMPercentage=50',
  '-Dcompose.application.configure.swing.globals=true',
  '-Dsun.java2d.uiScale.enabled=true'
]

export interface Psd2LiveCliRuntime {
  directory: string
  command: string
  jvmArgs: string[]
  classpath: string[]
  mainClass: string
  version: string
}

interface Psd2LiveCliManifest {
  schemaVersion: string
  version: string
  java: string
  classpath: string[]
  mainClass?: string
  jvmArgs?: string[]
  resourcesDir?: string
  runtimeDir?: string
}

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry.length === 0)) {
    return null
  }
  return value
}

function parseManifest(raw: unknown): Psd2LiveCliManifest | null {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const record = raw as Record<string, unknown>
  const version = record['version']
  const java = record['java']
  const classpath = stringArray(record['classpath'])
  const mainClass = record['mainClass']
  const jvmArgs = record['jvmArgs'] === undefined ? undefined : stringArray(record['jvmArgs'])
  const resourcesDir = record['resourcesDir']
  const runtimeDir = record['runtimeDir']
  if (
    record['schemaVersion'] !== PSD2LIVE_MANIFEST_SCHEMA ||
    typeof version !== 'string' ||
    version.length === 0 ||
    typeof java !== 'string' ||
    java.length === 0 ||
    classpath === null ||
    classpath.length === 0 ||
    (mainClass !== undefined && typeof mainClass !== 'string') ||
    (mainClass === undefined && record['mainClass'] !== undefined) ||
    jvmArgs === null ||
    (resourcesDir !== undefined && typeof resourcesDir !== 'string') ||
    (runtimeDir !== undefined && typeof runtimeDir !== 'string')
  ) {
    return null
  }
  return {
    schemaVersion: PSD2LIVE_MANIFEST_SCHEMA,
    version,
    java,
    classpath,
    ...(mainClass === undefined ? {} : { mainClass: mainClass as string }),
    ...(jvmArgs === undefined ? {} : { jvmArgs }),
    ...(resourcesDir === undefined ? {} : { resourcesDir: resourcesDir as string }),
    ...(runtimeDir === undefined ? {} : { runtimeDir: runtimeDir as string })
  }
}

function readManifest(path: string): Psd2LiveCliManifest | null {
  if (!existsSync(path)) return null
  try {
    return parseManifest(JSON.parse(readFileSync(path, 'utf8')))
  } catch {
    return null
  }
}

function runtimeFromManifest(root: string, manifest: Psd2LiveCliManifest): Psd2LiveCliRuntime | null {
  const command = resolve(root, manifest.java)
  const classpath = manifest.classpath.map((entry) => resolve(root, entry))
  if (!isFile(command) || classpath.some((entry) => !isFile(entry))) return null
  const args = [...BASE_JVM_ARGS, ...(manifest.jvmArgs ?? [])]
  const resources = manifest.resourcesDir === undefined ? null : resolve(root, manifest.resourcesDir)
  if (resources !== null && existsSync(resources)) {
    args.push(`-Dcompose.application.resources.dir=${resources}`)
  }
  const runtimeDir = manifest.runtimeDir === undefined ? null : resolve(root, manifest.runtimeDir)
  if (runtimeDir !== null && existsSync(runtimeDir)) {
    args.push(`-Dpsd2live.runtime.dir=${runtimeDir}`)
  }
  return {
    directory: root,
    command,
    jvmArgs: args,
    classpath,
    mainClass: manifest.mainClass ?? PSD2LIVE_MAIN_CLASS,
    version: manifest.version
  }
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile()
  } catch {
    return false
  }
}

function unquoteArg(line: string): string {
  const trimmed = line.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\')
  }
  return trimmed
}

function runtimeFromArgfile(root: string): Psd2LiveCliRuntime | null {
  const javaFile = join(root, 'build', 'run', 'java')
  const argsFile = join(root, 'build', 'run', 'jvm.args')
  if (!isFile(javaFile) || !isFile(argsFile)) return null
  let command: string
  try {
    command = readFileSync(javaFile, 'utf8').trim()
  } catch {
    return null
  }
  if (!isFile(command)) return null
  let args: string[]
  try {
    args = readFileSync(argsFile, 'utf8')
      .split(/\r?\n/)
      .map(unquoteArg)
      .filter((entry) => entry.length > 0)
  } catch {
    return null
  }
  const cpIndex = args.indexOf('-cp')
  const mainClass = args[args.length - 1] ?? ''
  if (cpIndex < 1 || cpIndex + 1 >= args.length || mainClass.length === 0) return null
  const classpath = (args[cpIndex + 1] ?? '').split(delimiter).filter((entry) => entry.length > 0)
  if (classpath.length === 0 || classpath.some((entry) => !isFile(entry))) return null
  return {
    directory: root,
    command,
    jvmArgs: args.slice(0, cpIndex),
    classpath,
    mainClass,
    version: psd2liveVersion(root)
  }
}

function psd2liveVersion(root: string): string {
  try {
    const match = readdirSync(join(root, 'build', 'libs')).find((name) => /^psd2live-.+\.jar$/.test(name))
    const version = match?.replace(/^psd2live-/, '').replace(/\.jar$/, '')
    return version !== undefined && version.length > 0 ? version : 'unknown'
  } catch {
    return 'unknown'
  }
}

async function ensureDevArgfiles(root: string): Promise<void> {
  const javaFile = join(root, 'build', 'run', 'java')
  const argsFile = join(root, 'build', 'run', 'jvm.args')
  if (isFile(javaFile) && isFile(argsFile)) return
  const gradlew = join(root, process.platform === 'win32' ? 'gradlew.bat' : 'gradlew')
  if (!existsSync(gradlew)) return
  try {
    await execFileAsync(gradlew, ['--offline', '-q', 'writeRunArgs'], {
      cwd: root,
      timeout: 120_000,
      maxBuffer: 1024 * 1024
    })
  } catch {
    // 本地 checkout 无法生成运行参数时继续回退到环境变量驱动的 MCP 路径。
  }
}

function isPsd2LiveSource(path: string): boolean {
  return existsSync(join(path, 'build.gradle.kts')) || existsSync(join(path, PSD2LIVE_CLI_MANIFEST))
}

function devSiblingCheckout(): string | null {
  const starts = [process.cwd(), typeof __dirname === 'string' ? __dirname : null].filter(
    (entry): entry is string => entry !== null
  )
  for (const start of starts) {
    let current = resolve(start)
    for (let depth = 0; depth < 5; depth += 1) {
      const candidate = join(current, 'psd2live')
      if (isPsd2LiveSource(candidate)) return candidate
      const parent = resolve(current, '..')
      if (parent === current) break
      const sibling = join(parent, 'psd2live')
      if (isPsd2LiveSource(sibling)) return sibling
      current = parent
    }
  }
  return null
}

function configuredPsd2LiveDir(env: NodeJS.ProcessEnv): string | null {
  const configured = env.PSD2LIVE_DIR?.trim()
  if (configured !== undefined && configured.length > 0) return resolve(configured)
  if (env.AGENT2LIVE_DEV_SIDECAR_WATCH === '1') return devSiblingCheckout()
  return null
}

/** 解析应用自带或本地开发 checkout 中的 PSD2Live CLI 运行时；无目录配置时返回 null。 */
export async function resolvePsd2LiveCliRuntime(
  env: NodeJS.ProcessEnv = process.env
): Promise<Psd2LiveCliRuntime | null> {
  const configured = configuredPsd2LiveDir(env)
  if (configured === null || !existsSync(configured)) return null
  const manifest = readManifest(join(configured, PSD2LIVE_CLI_MANIFEST))
  if (manifest !== null) return runtimeFromManifest(configured, manifest)
  await ensureDevArgfiles(configured)
  return runtimeFromArgfile(configured)
}

function stringHash(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function hashRigState(rigState: unknown): string {
  return stringHash(Buffer.from(JSON.stringify(rigState) ?? 'null', 'utf8'))
}

function bound(value: string, max: number): string {
  const compact = value.replace(/\s+/g, ' ').trim()
  return (compact.length === 0 ? 'unknown' : compact).slice(0, max)
}

function failureReason(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return bound(raw, 200)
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
      sha256: stringHash(bytes)
    })
  }
  return files
}

async function collectDescriptors(root: string): Promise<BinderFileDescriptor[]> {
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

interface CliProcessResult {
  code: number | null
  signal: NodeJS.Signals | null
  stderr: string
  stdout: string
}

function appendBounded(current: string, chunk: Buffer, max: number): string {
  if (current.length >= max) return current
  return (current + chunk.toString('utf8')).slice(0, max)
}

function runCliProcess(
  runtime: Psd2LiveCliRuntime,
  args: readonly string[],
  signal: AbortSignal
): Promise<CliProcessResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    if (signal.aborted) {
      rejectPromise(new AppError('LIVE2D_BINDER_CANCELLED', { step: 'export' }))
      return
    }
    const child = spawn(
      runtime.command,
      [...runtime.jvmArgs, '-cp', runtime.classpath.join(delimiter), runtime.mainClass, ...args],
      { cwd: runtime.directory, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] }
    )
    let stdout = ''
    let stderr = ''
    let killTimer: ReturnType<typeof setTimeout> | undefined
    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort)
      if (killTimer !== undefined) clearTimeout(killTimer)
    }
    const onAbort = (): void => {
      child.kill('SIGTERM')
      killTimer = setTimeout(() => child.kill('SIGKILL'), 3_000)
      killTimer.unref?.()
    }
    signal.addEventListener('abort', onAbort, { once: true })
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = appendBounded(stdout, chunk, DEFAULT_MAX_BUFFER)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = appendBounded(stderr, chunk, DEFAULT_MAX_BUFFER)
    })
    child.once('error', (error) => {
      cleanup()
      rejectPromise(new AppError('LIVE2D_BINDER_FAILED', { step: 'export', reason: failureReason(error) }))
    })
    child.once('close', (code, closeSignal) => {
      cleanup()
      if (signal.aborted) {
        rejectPromise(new AppError('LIVE2D_BINDER_CANCELLED', { step: 'export' }))
        return
      }
      resolvePromise({ code, signal: closeSignal, stderr, stdout })
    })
  })
}

function cliFailureReason(result: CliProcessResult): string {
  const lines = result.stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  const line = lines[lines.length - 1]
  if (line !== undefined) return bound(line, 200)
  return result.code === null ? `signal_${result.signal ?? 'unknown'}` : `exit_${String(result.code)}`
}

function phaseRecorder(evidence: BinderEvidence, now: () => number) {
  let step: BinderPhaseStep = 'worker'
  const phase = async <T>(name: BinderPhaseStep, action: () => Promise<T>): Promise<T> => {
    step = name
    const startedAt = now()
    try {
      const value = await action()
      evidence.phases.push({ step: name, status: 'ok', durationMs: Math.max(0, now() - startedAt) })
      return value
    } catch (error) {
      const failure: BinderEvidencePhase = {
        step: name,
        status: 'failed',
        durationMs: Math.max(0, now() - startedAt),
        ...(error instanceof AppError ? { code: error.code } : {}),
        reason:
          error instanceof AppError
            ? failureReason(new Error(String(error.details['reason'] ?? error)))
            : failureReason(error)
      }
      evidence.phases.push(failure)
      throw error
    }
  }
  return { phase, currentStep: () => step }
}

function binderFailure(
  error: unknown,
  fallbackStep: BinderPhaseStep
): { code: BinderErrorCode; details: Record<string, unknown> } {
  if (error instanceof AppError) {
    const code: BinderErrorCode =
      error.code === 'LIVE2D_BINDER_CANCELLED' || error.code === 'LIVE2D_BINDER_TIMEOUT'
        ? error.code
        : error.code === 'LIVE2D_BINDER_FAILED'
          ? 'LIVE2D_BINDER_FAILED'
          : 'LIVE2D_BINDER_FAILED'
    return { code, details: error.details }
  }
  return { code: 'LIVE2D_BINDER_FAILED', details: { step: fallbackStep, reason: failureReason(error) } }
}

/** 使用 PSD2Live CLI 执行一次隔离构建；输入与导出都在调用方提供的构建目录内。 */
export async function buildWithPsd2LiveCli(
  runtime: Psd2LiveCliRuntime,
  request: BinderBuildRequest,
  options: { now?: () => number } = {}
): Promise<BinderResult> {
  const now = options.now ?? Date.now
  const startedAt = now()
  const runDir = request.workDir
  const psdPath = join(runDir, request.archive ? 'input.psd2live' : 'input.psd')
  const exportDir = join(runDir, 'export')
  const binderVersion = `psd2live@${runtime.version}`
  const evidence: BinderEvidence = {
    runDir,
    psdPath,
    exportDir,
    target: 'moc3',
    serverName: 'psd2live-cli',
    binderVersion,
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
  const recorder = phaseRecorder(evidence, now)
  try {
    await recorder.phase('worker', async () => {
      if (request.signal.aborted) throw new AppError('LIVE2D_BINDER_CANCELLED', { step: 'worker' })
      await mkdir(runDir, { recursive: true })
      await mkdir(exportDir, { recursive: true })
      await writeFile(psdPath, request.psdBytes, { mode: 0o600 })
    })
    await recorder.phase('export', async () => {
      const result = await runCliProcess(
        runtime,
        request.archive
          ? ['export', psdPath, '--target', 'moc3', '--output', exportDir]
          : ['--input', psdPath, '--output', exportDir, '--no-cmo3', '--no-json'],
        request.signal
      )
      if (result.code !== 0) {
        throw new AppError('LIVE2D_BINDER_FAILED', { step: 'export', reason: cliFailureReason(result) })
      }
      return result
    })
    const files = await recorder.phase('collect', () => collectFiles(exportDir))
    if (files.length === 0) {
      throw new AppError('LIVE2D_BINDER_FAILED', { step: 'collect', reason: 'empty_export' })
    }
    evidence.files = files.map((file) => ({
      relativePath: file.relativePath,
      sizeBytes: file.bytes.byteLength,
      sha256: file.sha256
    }))
    evidence.finishedAt = now()
    return {
      files,
      binderVersion,
      providerVersion: `psd2live-cli@${runtime.version}`,
      evidence,
      durationMs: Math.max(0, evidence.finishedAt - startedAt)
    }
  } catch (error) {
    evidence.finishedAt = now()
    evidence.partialFiles = await collectDescriptors(exportDir)
    const normalized = binderFailure(error, recorder.currentStep())
    throw new BinderBuildError(normalized.code, normalized.details, evidence)
  }
}

export interface Psd2LiveCliBinderOptions {
  env?: NodeJS.ProcessEnv
  now?: () => number
  resolveRuntime?: () => Promise<Psd2LiveCliRuntime | null>
}

export function createPsd2LiveCliBinder(options: Psd2LiveCliBinderOptions = {}): BinderAdapter {
  const resolveRuntime = options.resolveRuntime ?? (() => resolvePsd2LiveCliRuntime(options.env))
  return {
    async build(request) {
      const runtime = await resolveRuntime()
      if (runtime === null) {
        throw new AppError('LIVE2D_BINDER_UNAVAILABLE', { reason: 'psd2live_cli_missing' })
      }
      return buildWithPsd2LiveCli(runtime, request, options.now === undefined ? {} : { now: options.now })
    }
  }
}

export interface LocalPsd2LiveBinderOptions extends Psd2LiveCliBinderOptions {
  workers: { ensure(config: BinderWorkerConfig): Promise<BinderWorkerLease> }
}

/**
 * 优先使用应用自带的 PSD2Live CLI 运行时（打包资源或本地 checkout）；
 * 没有 CLI 运行时或显式配置外部 MCP 时回退到原有 MCP worker 路径。
 */
export function createLocalPsd2LiveBinder(options: LocalPsd2LiveBinderOptions): BinderAdapter {
  const resolveRuntime = options.resolveRuntime ?? (() => resolvePsd2LiveCliRuntime(options.env))
  const mcp = createPsd2LiveBinder({
    workers: options.workers,
    ...(options.now === undefined ? {} : { now: options.now })
  })
  return {
    async build(request) {
      const runtime = await resolveRuntime()
      if (runtime === null) return mcp.build(request)
      return buildWithPsd2LiveCli(runtime, request, options.now === undefined ? {} : { now: options.now })
    }
  }
}
