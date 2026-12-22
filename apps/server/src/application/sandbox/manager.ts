import { spawn, type ChildProcess } from 'node:child_process'
import type Database from 'better-sqlite3'
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { chmod, lstat, readdir, rm, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import {
  SANDBOX_MAX_OUTPUT_FILES,
  SANDBOX_MAX_OUTPUT_FILE_BYTES,
  SANDBOX_TIMEOUT_MS,
  SANDBOX_MAX_TOTAL_BYTES,
  SANDBOX_OUTPUT_NAME,
  sandboxManifestSchema,
  type ArtifactStore,
  type Clock,
  type IdGenerator,
  type SandboxAvailability,
  type SandboxBackend,
  type SandboxInputFile,
  type SandboxManifest,
  type SandboxRunInput,
  type SandboxRunResult
} from '@agent2live/agent-runtime'
import { sha256Hex } from '@agent2live/contracts'
import type { AssetService } from '../../platform/services/assets'
import { buildNodeArgs, buildSandboxProfile, deriveSandboxProfileVersion } from './profile'
import { RUNNER_SOURCE, RUNNER_VERSION } from './runner-source'

export const MAX_OUTPUT_FILES = SANDBOX_MAX_OUTPUT_FILES
export const MAX_OUTPUT_BYTES = SANDBOX_MAX_TOTAL_BYTES
export const MAX_OUTPUT_FILE_BYTES = SANDBOX_MAX_OUTPUT_FILE_BYTES
export const MAX_LOG_BYTES = 64 * 1024
export const MAX_HEAP_MB = 512
export const DEFAULT_TIMEOUT_MS = SANDBOX_TIMEOUT_MS

const SANDBOX_EXEC = '/usr/bin/sandbox-exec'
const SANDBOX_RUNNER_MODEL_REF = 'sandbox-runner'
const PROBE_CACHE_MS = 60_000
const PROBE_TIMEOUT_MS = 15_000
const LIMIT_WATCHDOG_MS = 500
export const SANDBOX_STDERR_PREVIEW_BYTES = 2048
// result.json 位于脚本可写的 evidence 目录；先限制读取大小，避免脚本用巨型 JSON 在宿主解析前耗尽内存。
const MAX_EVIDENCE_BYTES = 1024 * 1024

type SandboxDbStatus =
  | 'succeeded'
  | 'failed'
  | 'timeout'
  | 'limit_exceeded'
  | 'manifest_invalid'
  | 'unavailable'

type SandboxMediaType = 'image/png' | 'image/jpeg' | 'image/webp'

// 脚本产出只有文件的声明与 hash，assetId 由宿主在 ingest 之后补上，因此证据 schema 不允许它出现。
const sandboxEvidenceSchema = z
  .object({
    outputs: z
      .array(
        z
          .object({
            name: z.string().regex(SANDBOX_OUTPUT_NAME),
            mediaType: z.enum(['image/png', 'image/jpeg', 'image/webp']),
            sha256: z.string().regex(/^[0-9a-f]{64}$/),
            bytes: z.number().int().positive()
          })
          .strict()
      )
      .max(MAX_OUTPUT_FILES),
    notes: z.array(z.string().max(2000)).max(20),
    metrics: z
      .object({
        heapUsedBytes: z.number().nonnegative().optional()
      })
      .strict()
      .optional()
  })
  .strict()

type SandboxEvidence = z.infer<typeof sandboxEvidenceSchema>
type SandboxEvidenceOutput = SandboxEvidence['outputs'][number]

interface RunDirs {
  input: string
  script: string
  runtime: string
  output: string
  evidence: string
}

interface VerifiedOutput {
  name: string
  mediaType: SandboxMediaType
  sha256: string
  bytes: Buffer
}

interface InputHash {
  name: string
  sha256: string
}

interface LogCollector {
  push(chunk: Buffer): void
  digest(): string
  preview(maxBytes: number): string
}

interface NodeRuntime {
  path: string
  electronAsNode: boolean
}

interface ChildWatch {
  intervalMs: number
  check: () => string | null
}

interface ChildOutcome {
  termination: 'timeout' | 'abort' | 'limit' | null
  limitDetail: string | null
  exitCode: number | null
  signal: string | null
  stdout: LogCollector
  stderr: LogCollector
}

export interface SandboxManagerDeps {
  fileGrants?: import('../../platform/services/file-grants').FileGrantService
  allowFiles?: (definitionId: string) => boolean
  dataDir: string
  db: Database.Database
  clock: Clock
  assets: Pick<AssetService, 'openContent' | 'ingestGenerated'>
  ids: IdGenerator
  artifacts?: ArtifactStore
  platform?: NodeJS.Platform
  nodePath?: string
  runtime?: { nodePath: string; electronAsNode: boolean }
  runnerDeadlineMs?: number
  probe?: () => Promise<SandboxAvailability>
  spawnImpl?: typeof spawn
}

class SandboxFailure extends Error {
  constructor(
    readonly code: string,
    readonly detail: string,
    readonly status: SandboxDbStatus
  ) {
    super(code)
    this.name = 'SandboxFailure'
  }
}

class TreeLimit extends Error {
  constructor(readonly detail: string) {
    super(detail)
    this.name = 'TreeLimit'
  }
}

function realpathIfExists(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

function isExecutable(path: string): boolean {
  try {
    accessSync(path, fsConstants.X_OK)
    return true
  } catch {
    return false
  }
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === code
}

function isForeignKeyConstraint(error: unknown): boolean {
  return error instanceof Error && (error as { code?: unknown }).code === 'SQLITE_CONSTRAINT_FOREIGNKEY'
}

function logPreview(chunks: readonly Buffer[], maxBytes: number): string {
  const buffer = Buffer.concat(chunks)
  if (buffer.length <= maxBytes) return buffer.toString('utf8')
  let end = maxBytes
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end -= 1
  return buffer.subarray(0, end).toString('utf8')
}

function createLogCollector(): LogCollector {
  const chunks: Buffer[] = []
  let size = 0
  return {
    push(chunk) {
      if (size >= MAX_LOG_BYTES) return
      const remaining = MAX_LOG_BYTES - size
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
      chunks.push(slice)
      size += slice.length
    },
    digest() {
      return sha256Hex(Buffer.concat(chunks))
    },
    preview(maxBytes) {
      return logPreview(chunks, maxBytes)
    }
  }
}

function killProcessGroup(child: ChildProcess): void {
  const pid = child.pid
  if (pid !== undefined) {
    try {
      process.kill(-pid, 'SIGKILL')
      return
    } catch {
      // 进程组已消失或尚未建立；退回单进程终止，close 仍会到达。
    }
  }
  try {
    child.kill('SIGKILL')
  } catch {
    // 已经退出时无需处理。
  }
}

function resolveNodeRuntime(deps: {
  nodePath?: string
  runtime?: { nodePath: string; electronAsNode: boolean }
}): NodeRuntime {
  if (deps.runtime !== undefined) {
    return {
      path: realpathIfExists(deps.runtime.nodePath),
      electronAsNode: deps.runtime.electronAsNode
    }
  }
  if (deps.nodePath !== undefined && deps.nodePath.length > 0) {
    return { path: realpathIfExists(deps.nodePath), electronAsNode: false }
  }
  const fromEnv = process.env.AGENT2LIVE_SANDBOX_NODE
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return { path: realpathIfExists(fromEnv), electronAsNode: false }
  }
  const electron = typeof (process.versions as { electron?: unknown }).electron === 'string'
  return { path: realpathIfExists(process.execPath), electronAsNode: electron }
}

/**
 * Electron 的 Helper 位于 Electron.app/Contents/Frameworks/Electron Helper.app/...；
 * 真正的 dyld 读取根是最外层 .app 的 Contents/Frameworks。逐级向上取第一个存在的候选，
 * 避免依赖固定的目录层级。
 */
function electronFrameworkRoot(execPath: string): string | null {
  let cursor = dirname(realpathIfExists(execPath))
  for (let depth = 0; depth < 8; depth += 1) {
    const candidate = join(cursor, 'Contents', 'Frameworks')
    if (existsSync(candidate)) return realpathIfExists(candidate)
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  return null
}

function resolveExtraReadPaths(runtime: NodeRuntime): { paths: string[]; reason: string | null } {
  if (!runtime.electronAsNode) return { paths: [], reason: null }
  const framework = electronFrameworkRoot(runtime.path)
  if (framework === null) return { paths: [], reason: 'electron framework root is missing' }
  // Node 的 --allow-fs-read 以逗号分隔多个根，路径中的逗号会扩大授权范围。
  if (framework.includes(',')) return { paths: [], reason: 'sandbox read root contains a comma' }
  return { paths: [framework], reason: null }
}

function clampTimeout(value: number): number {
  const requested = Number.isFinite(value) ? Math.floor(value) : DEFAULT_TIMEOUT_MS
  return Math.min(Math.max(requested, 1), DEFAULT_TIMEOUT_MS)
}

function resolveRunnerDeadline(override: number | undefined, timeoutMs: number): number {
  const requested = override === undefined ? timeoutMs : Math.floor(override)
  if (!Number.isFinite(requested) || requested < 1) return 1
  return requested
}

function isDotSegment(name: string): boolean {
  return name === '.' || name === '..'
}

function isUnsafePathSegment(value: string): boolean {
  return (
    value.length === 0 ||
    isDotSegment(value) ||
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('\0')
  )
}

function unavailable(reason: string, runtime?: NodeRuntime): SandboxAvailability {
  const runtimeVersion = process.versions.node
  return {
    available: false,
    backend: 'unavailable',
    profileVersion: deriveSandboxProfileVersion({
      electronAsNode: runtime?.electronAsNode ?? false,
      nodeVersion: runtimeVersion
    }),
    runtimeVersion,
    reason
  }
}

function sanitizeDiagnostic(text: string): string {
  const cleaned = text
    .replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return cleaned.slice(0, 500)
}

function probeFailure(base: string, diagnostic: string): string {
  const tail = sanitizeDiagnostic(diagnostic)
  return tail.length > 0 ? `${base}: ${tail}` : base
}

interface ProbeOutcome {
  code: number | null
  signal: NodeJS.Signals | null
  stdout: string
  stderr: string
}

async function runProbeChild(
  spawnImpl: typeof spawn,
  args: string[],
  cwd: string,
  env: Record<string, string>
): Promise<ProbeOutcome> {
  return new Promise((resolvePromise) => {
    let child: ChildProcess
    try {
      child = spawnImpl(SANDBOX_EXEC, args, {
        detached: true,
        env,
        cwd,
        stdio: ['ignore', 'pipe', 'pipe']
      })
    } catch {
      resolvePromise({ code: null, signal: null, stdout: '', stderr: 'spawn failed' })
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    let timer: NodeJS.Timeout | null = null
    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      resolvePromise({ code, signal, stdout, stderr })
    }
    timer = setTimeout(() => {
      killProcessGroup(child)
    }, PROBE_TIMEOUT_MS)
    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (stdout.length < MAX_LOG_BYTES) stdout += chunk.toString()
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length < MAX_LOG_BYTES) stderr += chunk.toString()
    })
    child.on('close', (code, signal) => finish(code, signal))
    child.on('error', (error) => {
      if (stderr.length === 0) stderr = error instanceof Error ? error.message : String(error)
      finish(null, null)
    })
  })
}

async function probeOnce(
  runtime: NodeRuntime,
  platform: NodeJS.Platform,
  spawnImpl: typeof spawn
): Promise<SandboxAvailability> {
  if (platform !== 'darwin') return unavailable(`platform ${platform} is not darwin`, runtime)
  if (runtime.path.includes(',')) {
    return unavailable('sandbox node path contains a comma', runtime)
  }
  if (!isExecutable(SANDBOX_EXEC)) return unavailable('sandbox-exec is not executable', runtime)
  if (!existsSync(runtime.path)) return unavailable('sandbox node runtime is missing', runtime)
  const extra = resolveExtraReadPaths(runtime)
  if (extra.reason !== null) return unavailable(extra.reason, runtime)
  const base = realpathIfExists(tmpdir())
  let root: string | null = null
  try {
    root = mkdtempSync(join(base, 'a2l-sandbox-probe-'))
    if (root.includes(',')) return unavailable('sandbox probe path contains a comma', runtime)
    const dirs = {
      input: join(root, 'input'),
      script: join(root, 'script'),
      runtime: join(root, 'runtime'),
      output: join(root, 'output'),
      evidence: join(root, 'evidence')
    }
    for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(
      join(root, 'profile.sbpl'),
      buildSandboxProfile({
        runRoot: root,
        nodePath: runtime.path,
        extraReadPaths: extra.paths
      })
    )
    const env: Record<string, string> = {
      PATH: '/usr/bin:/bin',
      HOME: root,
      TMPDIR: dirs.output,
      A2L_RUN_ROOT: root
    }
    if (runtime.electronAsNode) env.ELECTRON_RUN_AS_NODE = '1'
    const argsFor = (entry: string): string[] => [
      '-f',
      join(root!, 'profile.sbpl'),
      runtime.path,
      ...buildNodeArgs({
        runRoot: root!,
        maxOldSpaceMb: MAX_HEAP_MB,
        extraReadPaths: extra.paths
      }),
      entry
    ]
    const smokeEntry = join(dirs.script, 'main.mjs')
    writeFileSync(smokeEntry, "process.stdout.write('ok ' + process.versions.node + '\\n')\n")
    const smoke = await runProbeChild(spawnImpl, argsFor(smokeEntry), root, env)
    const version = /^ok (\S+)/.exec(smoke.stdout.trim())
    if (smoke.code !== 0 || version === null) {
      return unavailable(probeFailure('sandbox smoke test failed', smoke.stderr), runtime)
    }
    const runtimeVersion = version[1]!
    const violationEntry = join(dirs.script, 'violation.cjs')
    writeFileSync(violationEntry, "require('node:fs').readFileSync('/etc/passwd')\n")
    const violation = await runProbeChild(spawnImpl, argsFor(violationEntry), root, env)
    // 探测子进程必须以非零状态或信号结束才算被拒绝；null 退出可能只是启动失败。
    const denied = violation.signal !== null || (violation.code !== null && violation.code !== 0)
    if (!denied) {
      return unavailable(probeFailure('sandbox isolation probe was not denied', violation.stderr), runtime)
    }
    return {
      available: true,
      backend: 'macos-sandbox-exec',
      profileVersion: deriveSandboxProfileVersion({
        electronAsNode: runtime.electronAsNode,
        nodeVersion: runtimeVersion
      }),
      runtimeVersion
    }
  } catch {
    return unavailable('sandbox probe failed', runtime)
  } finally {
    if (root !== null) rmSync(root, { recursive: true, force: true })
  }
}

const probeCache = new Map<string, { at: number; value: SandboxAvailability }>()

async function defaultProbe(
  runtime: NodeRuntime,
  platform: NodeJS.Platform,
  spawnImpl: typeof spawn
): Promise<SandboxAvailability> {
  const key = `${platform}:${runtime.path}:${runtime.electronAsNode ? 'electron' : 'node'}`
  const cached = probeCache.get(key)
  const now = Date.now()
  if (cached !== undefined && now - cached.at < PROBE_CACHE_MS) return cached.value
  const value = await probeOnce(runtime, platform, spawnImpl)
  probeCache.set(key, { at: now, value })
  return value
}

function readEvidence(path: string): SandboxEvidence {
  let info
  try {
    info = lstatSync(path)
  } catch {
    throw new SandboxFailure('SANDBOX_MANIFEST_INVALID', 'missing_evidence', 'manifest_invalid')
  }
  if (!info.isFile()) {
    throw new SandboxFailure('SANDBOX_MANIFEST_INVALID', 'missing_evidence', 'manifest_invalid')
  }
  if (info.size > MAX_EVIDENCE_BYTES) {
    throw new SandboxFailure('SANDBOX_LIMIT_EXCEEDED', 'evidence_bytes', 'limit_exceeded')
  }
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    throw new SandboxFailure('SANDBOX_MANIFEST_INVALID', 'evidence_parse', 'manifest_invalid')
  }
  if (typeof raw === 'object' && raw !== null) {
    const outputs = (raw as { outputs?: unknown }).outputs
    if (Array.isArray(outputs) && outputs.length > MAX_OUTPUT_FILES) {
      throw new SandboxFailure('SANDBOX_LIMIT_EXCEEDED', 'output_count', 'limit_exceeded')
    }
  }
  const parsed = sandboxEvidenceSchema.safeParse(raw)
  if (!parsed.success) {
    throw new SandboxFailure('SANDBOX_MANIFEST_INVALID', 'evidence_schema', 'manifest_invalid')
  }
  return parsed.data
}

function walkFiles(root: string, visit: (path: string, size: number) => void): void {
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return
    throw error
  }
  for (const entry of entries) {
    const target = join(root, entry.name)
    let info
    try {
      info = lstatSync(target)
    } catch (error) {
      // 并发写盘时条目可能在 readdir 与 lstat 之间消失；跳过而不是当作超限。
      if (isErrno(error, 'ENOENT')) continue
      throw error
    }
    // lstat 不跟随符号链接：链接本身不计字节，声明的链接产物会在 manifest 校验时被拒绝。
    if (info.isSymbolicLink()) continue
    if (info.isDirectory()) walkFiles(target, visit)
    else if (info.isFile()) visit(target, info.size)
  }
}

/**
 * output 与 evidence 都是脚本可写区域：output 计文件数与单文件上限，两棵树合计计总字节，
 * result.json 另有 1MiB 上限。任何无法读取的目录都按超限失败，避免脚本用权限位逃避统计。
 */
function treeLimitViolation(dirs: RunDirs): string | null {
  let outputFiles = 0
  let outputBytes = 0
  let evidenceBytes = 0
  try {
    walkFiles(dirs.output, (_path, size) => {
      outputFiles += 1
      outputBytes += size
      if (size > SANDBOX_MAX_OUTPUT_FILE_BYTES) throw new TreeLimit('output_file_bytes')
      if (outputFiles > SANDBOX_MAX_OUTPUT_FILES) throw new TreeLimit('output_count')
      if (outputBytes > SANDBOX_MAX_TOTAL_BYTES) throw new TreeLimit('total_bytes')
    })
  } catch (error) {
    if (error instanceof TreeLimit) return error.detail
    return 'output_unreadable'
  }
  try {
    walkFiles(dirs.evidence, (path, size) => {
      evidenceBytes += size
      if (path === join(dirs.evidence, 'result.json') && size > MAX_EVIDENCE_BYTES) {
        throw new TreeLimit('evidence_bytes')
      }
      if (outputBytes + evidenceBytes > SANDBOX_MAX_TOTAL_BYTES) {
        throw new TreeLimit('total_bytes')
      }
    })
  } catch (error) {
    if (error instanceof TreeLimit) return error.detail
    return 'evidence_unreadable'
  }
  return null
}

function verifyOutputs(outputs: SandboxEvidenceOutput[], outputDir: string): VerifiedOutput[] {
  const claimedTotal = outputs.reduce((sum, output) => sum + output.bytes, 0)
  if (claimedTotal > MAX_OUTPUT_BYTES) {
    throw new SandboxFailure('SANDBOX_LIMIT_EXCEEDED', 'output_bytes', 'limit_exceeded')
  }
  const seen = new Set<string>()
  let total = 0
  const verified: VerifiedOutput[] = []
  for (const output of outputs) {
    if (seen.has(output.name)) {
      throw new SandboxFailure('SANDBOX_MANIFEST_INVALID', 'output_duplicate', 'manifest_invalid')
    }
    seen.add(output.name)
    if (isDotSegment(output.name)) {
      throw new SandboxFailure('SANDBOX_MANIFEST_INVALID', 'output_name', 'manifest_invalid')
    }
    const target = resolve(outputDir, output.name)
    if (dirname(target) !== outputDir) {
      throw new SandboxFailure('SANDBOX_MANIFEST_INVALID', 'output_path', 'manifest_invalid')
    }
    let info
    try {
      info = lstatSync(target)
    } catch {
      throw new SandboxFailure('SANDBOX_MANIFEST_INVALID', 'output_missing', 'manifest_invalid')
    }
    if (!info.isFile()) {
      throw new SandboxFailure('SANDBOX_MANIFEST_INVALID', 'output_not_flat', 'manifest_invalid')
    }
    if (info.size > SANDBOX_MAX_OUTPUT_FILE_BYTES) {
      throw new SandboxFailure('SANDBOX_LIMIT_EXCEEDED', 'output_file_bytes', 'limit_exceeded')
    }
    if (info.size !== output.bytes) {
      throw new SandboxFailure('SANDBOX_MANIFEST_INVALID', 'output_size', 'manifest_invalid')
    }
    const bytes = readFileSync(target)
    if (bytes.length !== output.bytes) {
      throw new SandboxFailure('SANDBOX_MANIFEST_INVALID', 'output_size', 'manifest_invalid')
    }
    if (sha256Hex(bytes) !== output.sha256) {
      throw new SandboxFailure('SANDBOX_MANIFEST_INVALID', 'output_hash', 'manifest_invalid')
    }
    total += bytes.length
    if (total > MAX_OUTPUT_BYTES) {
      throw new SandboxFailure('SANDBOX_LIMIT_EXCEEDED', 'output_bytes', 'limit_exceeded')
    }
    verified.push({
      name: output.name,
      mediaType: output.mediaType,
      sha256: output.sha256,
      bytes
    })
  }
  return verified
}

function waitForChild(
  child: ChildProcess,
  timeoutMs: number,
  signal: AbortSignal,
  watch?: ChildWatch
): Promise<ChildOutcome> {
  return new Promise((resolvePromise, rejectPromise) => {
    const stdout = createLogCollector()
    const stderr = createLogCollector()
    let termination: ChildOutcome['termination'] = null
    let limitDetail: string | null = null
    let settled = false
    let timer: NodeJS.Timeout | null = null
    let watchTimer: NodeJS.Timeout | null = null
    let onAbort = (): void => undefined
    const settle = (outcome: ChildOutcome): void => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      if (watchTimer !== null) clearInterval(watchTimer)
      signal.removeEventListener('abort', onAbort)
      resolvePromise(outcome)
    }
    const fail = (error: unknown): void => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      if (watchTimer !== null) clearInterval(watchTimer)
      signal.removeEventListener('abort', onAbort)
      rejectPromise(error)
    }
    const terminate = (reason: 'timeout' | 'abort' | 'limit'): void => {
      if (termination !== null) return
      termination = reason
      killProcessGroup(child)
    }
    onAbort = () => terminate('abort')
    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    })
    child.on('error', fail)
    child.on('close', (code, closeSignal) => {
      settle({ termination, limitDetail, exitCode: code, signal: closeSignal, stdout, stderr })
    })
    timer = setTimeout(() => terminate('timeout'), timeoutMs)
    if (watch !== undefined) {
      watchTimer = setInterval(() => {
        let detail: string | null = null
        try {
          detail = watch.check()
        } catch {
          detail = null
        }
        if (detail === null) return
        limitDetail = detail
        terminate('limit')
      }, watch.intervalMs)
      if (typeof watchTimer.unref === 'function') watchTimer.unref()
    }
    // 极端情况下 close 可能在注册回调时同步到达；此时不再挂 abort 监听，也不再保留定时器。
    if (settled) {
      clearTimeout(timer)
      timer = null
      if (watchTimer !== null) {
        clearInterval(watchTimer)
        watchTimer = null
      }
    } else {
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) terminate('abort')
    }
  })
}

/**
 * 脚本可以把目录 chmod 成 000；清理前先递归恢复宿主所需的访问位，再删除。
 * 任何清理错误都由调用方吞掉，运行结论不能被清理失败改写。
 */
async function makeRemovable(path: string): Promise<void> {
  let info
  try {
    info = await lstat(path)
  } catch {
    return
  }
  // chmod 会跟随符号链接；脚本放的链接只删除链接本身，绝不改动宿主外的目标。
  if (info.isSymbolicLink()) return
  if (info.isDirectory()) {
    try {
      await chmod(path, 0o700)
    } catch {
      // 目录可能已被并发删除；继续尝试其子项。
    }
    let names: string[] = []
    try {
      names = await readdir(path)
    } catch {
      return
    }
    for (const name of names) await makeRemovable(join(path, name))
    return
  }
  try {
    await chmod(path, 0o600)
  } catch {
    // 文件可能已被并发删除。
  }
}

async function removeTree(path: string): Promise<void> {
  await makeRemovable(path)
  await rm(path, { recursive: true, force: true, maxRetries: 3 })
}

async function removeEmptyParents(runRoot: string): Promise<void> {
  let current = dirname(runRoot)
  // 只回收 <dataDir>/sandbox/<runId> 与空的 sandbox 根；继续向上会碰到业务数据。
  for (let depth = 0; depth < 2; depth += 1) {
    try {
      await rmdir(current)
    } catch {
      return
    }
    current = dirname(current)
  }
}

async function collectSandboxGarbage(dataDir: string): Promise<void> {
  const root = join(dataDir, 'sandbox')
  let entries
  try {
    entries = await readdir(root, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    try {
      await removeTree(join(root, entry.name))
    } catch {
      // 单个残留目录清不掉时保留，下一次启动再试。
    }
  }
  try {
    await rmdir(root)
  } catch {
    // 仍有内容或已被删除。
  }
}

function authorizedAsset(value: unknown, id: string): boolean {
  if (typeof value !== 'object' || !value) return false
  return Object.entries(value).some(([key, item]) =>
    ['previewAssetId', 'pixelAssetId', 'assetId'].includes(key) ? item === id : authorizedAsset(item, id)
  )
}

/** 仅信任宿主写入的运行快照与当前会话授权，不从模型参数推导所属范围。 */
async function readInput(deps: SandboxManagerDeps, input: SandboxRunInput, file: SandboxInputFile) {
  const run = deps.db
    .prepare(
      "select session_id,scope_kind,scope_id,definition_id,context_json from agent_runs where id=? and status='running'"
    )
    .get(input.runId) as
    | {
        session_id: string
        scope_kind: string
        scope_id: string
        definition_id: string
        context_json: string
      }
    | undefined
  if (!run) throw new Error('inactive run')
  if ('rootId' in file) {
    if (!deps.fileGrants || !deps.allowFiles?.(run.definition_id)) throw new Error('file disabled')
    return Buffer.from(
      await deps.fileGrants.readText(
        {
          definitionId: run.definition_id,
          sessionId: run.session_id,
          scope: { kind: run.scope_kind, id: run.scope_id },
          signal: input.signal
        },
        file.rootId,
        file.path
      )
    )
  }
  const { input: snapshot } = JSON.parse(run.context_json)
  if (
    !file.assetId ||
    !(
      snapshot?.sourceArtAssetId === file.assetId ||
      snapshot?.selectionMaskAssetId === file.assetId ||
      authorizedAsset(snapshot?.documents?.layers, file.assetId) ||
      authorizedAsset(snapshot?.boardReferenceAssets, file.assetId)
    )
  )
    throw new Error('unauthorized asset')
  return deps.assets.openContent(file.assetId).bytes
}

async function stageInputFiles(
  deps: SandboxManagerDeps,
  input: SandboxRunInput,
  inputDir: string
): Promise<InputHash[]> {
  const files = input.inputs
  const seen = new Set<string>()
  const hashes: InputHash[] = []
  for (const file of files) {
    if (!SANDBOX_OUTPUT_NAME.test(file.name) || isDotSegment(file.name) || seen.has(file.name)) {
      throw new SandboxFailure('SANDBOX_INPUT_INVALID', 'input_name', 'failed')
    }
    seen.add(file.name)
    let bytes: Buffer
    try {
      bytes = await readInput(deps, input, file)
    } catch {
      throw new SandboxFailure('SANDBOX_INPUT_INVALID', 'input_asset', 'failed')
    }
    writeFileSync(join(inputDir, file.name), bytes, { mode: 0o400 })
    hashes.push({ name: file.name, sha256: sha256Hex(bytes) })
  }
  return hashes
}

function sandboxChildEnv(input: {
  runtime: NodeRuntime
  canonicalRoot: string
  outputDir: string
  entry: string
  deadlineMs: number
}): Record<string, string> {
  const env: Record<string, string> = {
    PATH: '/usr/bin:/bin',
    HOME: input.canonicalRoot,
    TMPDIR: input.outputDir,
    A2L_RUN_ROOT: input.canonicalRoot,
    A2L_ENTRY: input.entry,
    A2L_DEADLINE_MS: String(input.deadlineMs)
  }
  if (input.runtime.electronAsNode) env.ELECTRON_RUN_AS_NODE = '1'
  return env
}

function sandboxFailureResult(input: {
  code: string
  detail: string
  stderrPreview: string | null
  durationMs: number
  exitCode: number | null
  signal: string | null
}): SandboxRunResult {
  return {
    ok: false,
    code: input.code,
    detail: input.detail,
    ...(input.stderrPreview === null || input.stderrPreview.length === 0
      ? {}
      : { stderrPreview: input.stderrPreview }),
    durationMs: input.durationMs,
    exitCode: input.exitCode,
    signal: input.signal
  }
}

export function createMacSandboxManager(deps: SandboxManagerDeps): SandboxBackend {
  const platform = deps.platform ?? process.platform
  const spawnImpl = deps.spawnImpl ?? spawn
  let garbageCollection: Promise<void> | null = null

  function ensureStartupGc(): Promise<void> {
    if (garbageCollection === null) {
      garbageCollection =
        process.env.AGENT2LIVE_SANDBOX_KEEP_RUNS === '1'
          ? Promise.resolve()
          : collectSandboxGarbage(deps.dataDir)
    }
    return garbageCollection
  }

  async function availability(): Promise<SandboxAvailability> {
    const runtime = resolveNodeRuntime(deps)
    await ensureStartupGc()
    if (platform !== 'darwin') return unavailable(`platform ${platform} is not darwin`, runtime)
    try {
      if (deps.probe !== undefined) return await deps.probe()
      return await defaultProbe(runtime, platform, spawnImpl)
    } catch {
      return unavailable('sandbox probe failed', runtime)
    }
  }

  async function ingestOutputs(
    verified: VerifiedOutput[],
    notes: string[],
    sandboxRunId: string
  ): Promise<SandboxManifest> {
    const outputs: SandboxManifest['outputs'] = []
    for (const output of verified) {
      let assetId: string
      try {
        const result = await deps.assets.ingestGenerated({
          bytes: output.bytes,
          mimeType: output.mediaType,
          sourceRef: `sandbox:${sandboxRunId}`,
          modelRef: SANDBOX_RUNNER_MODEL_REF
        })
        assetId = result.asset.id
      } catch {
        throw new SandboxFailure('SANDBOX_MANIFEST_INVALID', 'output_asset', 'manifest_invalid')
      }
      outputs.push({
        name: output.name,
        mediaType: output.mediaType,
        sha256: output.sha256,
        bytes: output.bytes.length,
        assetId
      })
    }
    const parsed = sandboxManifestSchema.safeParse({
      schemaVersion: 'sandbox-manifest/1',
      outputs,
      notes
    })
    if (!parsed.success) {
      throw new SandboxFailure('SANDBOX_MANIFEST_INVALID', 'manifest', 'manifest_invalid')
    }
    return parsed.data
  }

  async function storeEvidence(
    manifest: SandboxManifest,
    context: {
      runId: string
      sandboxRunId: string
      profileVersion: string
      runtimeVersion: string
      toolCallId?: string
    },
    metrics: SandboxEvidence['metrics']
  ): Promise<string> {
    let evidenceArtifactId: string | null = null
    if (deps.artifacts !== undefined) {
      try {
        const stored = await deps.artifacts.put({
          runId: context.runId,
          kind: 'evidence',
          mediaType: 'application/json',
          bytes: Buffer.from(JSON.stringify(manifest), 'utf8'),
          meta: {
            sandboxRunId: context.sandboxRunId,
            profileVersion: context.profileVersion,
            runnerVersion: RUNNER_VERSION,
            runtimeVersion: context.runtimeVersion
          }
        })
        evidenceArtifactId = stored.artifactId
      } catch {
        // evidence 只是运行结论的附属物；存储失败不回滚已经验证并入库的产物。
        evidenceArtifactId = null
      }
    }
    const extension: Record<string, unknown> = {
      profileVersion: context.profileVersion,
      runnerVersion: RUNNER_VERSION,
      runtimeVersion: context.runtimeVersion
    }
    if (evidenceArtifactId !== null) extension.evidenceArtifactId = evidenceArtifactId
    if (context.toolCallId !== undefined) extension.toolCallId = context.toolCallId
    const heapUsedBytes = metrics?.heapUsedBytes
    if (typeof heapUsedBytes === 'number') extension.metrics = { heapUsedBytes }
    return JSON.stringify({ ...manifest, ...extension })
  }

  async function run(input: SandboxRunInput): Promise<SandboxRunResult> {
    const startedAt = Date.now()
    const runtime = resolveNodeRuntime(deps)
    const scriptHash = sha256Hex(input.script.source)
    let sandboxRunId: string | null = null
    let runRoot: string | null = null
    let backend = platform === 'darwin' ? 'macos-sandbox-exec' : 'unavailable'
    let profileVersion = deriveSandboxProfileVersion({
      electronAsNode: runtime.electronAsNode,
      nodeVersion: process.versions.node
    })
    let runtimeVersion = process.versions.node
    let exitCode: number | null = null
    let exitSignal: string | null = null
    let stdoutDigest: string | null = null
    let stderrDigest: string | null = null
    let stderrPreview: string | null = null
    let inputHashes: InputHash[] = []
    let manifestJson: string | null = null

    const record = (status: SandboxDbStatus, durationMs: number): void => {
      if (sandboxRunId === null) return
      try {
        deps.db
          .prepare(
            `insert into agent_sandbox_runs
               (id, run_id, backend, profile_version, runner_version, script_hash, input_hashes_json,
                status, exit_code, signal, duration_ms, stdout_digest, stderr_digest, manifest_json, created_at)
             values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            sandboxRunId,
            input.runId,
            backend,
            profileVersion,
            RUNNER_VERSION,
            scriptHash,
            JSON.stringify(inputHashes),
            status,
            exitCode,
            exitSignal,
            durationMs,
            stdoutDigest,
            stderrDigest,
            manifestJson,
            deps.clock.now()
          )
      } catch (error) {
        // 父 run 行缺失是预期情况（运行本身仍有效）；其他写入失败只记录，不能改写运行结论。
        if (!isForeignKeyConstraint(error)) {
          console.error('sandbox audit insert failed', error instanceof Error ? error.message : String(error))
        }
      }
    }

    try {
      await ensureStartupGc()
      sandboxRunId = deps.ids.next('agentSandboxRun')
      // Node 的 --allow-fs-read 以逗号分隔多个根，路径中的逗号会扩大授权范围。
      if (runtime.path.includes(',')) {
        throw new SandboxFailure('SANDBOX_PROFILE_INVALID', 'node_path', 'failed')
      }
      const baseDir = realpathIfExists(deps.dataDir)
      if (isUnsafePathSegment(input.runId) || isUnsafePathSegment(sandboxRunId)) {
        throw new SandboxFailure('SANDBOX_PROFILE_INVALID', 'run_id', 'failed')
      }
      const composedRoot = join(baseDir, 'sandbox', input.runId, sandboxRunId)
      if (composedRoot.includes(',')) {
        throw new SandboxFailure('SANDBOX_PROFILE_INVALID', 'run_root', 'failed')
      }
      const state = await availability()
      backend = state.backend
      profileVersion = state.profileVersion
      if (state.runtimeVersion !== undefined) runtimeVersion = state.runtimeVersion
      if (!state.available) {
        throw new SandboxFailure('SANDBOX_UNAVAILABLE', state.reason ?? 'unavailable', 'unavailable')
      }
      const extraReadPaths = resolveExtraReadPaths(runtime)
      if (extraReadPaths.reason !== null) {
        throw new SandboxFailure('SANDBOX_UNAVAILABLE', extraReadPaths.reason, 'unavailable')
      }
      if (input.signal.aborted) {
        throw new SandboxFailure('SANDBOX_SCRIPT_FAILED', 'aborted', 'failed')
      }
      const timeoutMs = clampTimeout(input.timeoutMs)

      runRoot = composedRoot
      mkdirSync(composedRoot, { recursive: true, mode: 0o700 })
      // Node 的 permission 模型会 realpath 入口与各根；符号链接祖先会让受限读取越过允许的子路径。
      const canonicalRoot = realpathSync(composedRoot)
      if (canonicalRoot.includes(',')) {
        throw new SandboxFailure('SANDBOX_PROFILE_INVALID', 'run_root', 'failed')
      }
      runRoot = canonicalRoot
      const dirs: RunDirs = {
        input: join(canonicalRoot, 'input'),
        script: join(canonicalRoot, 'script'),
        runtime: join(canonicalRoot, 'runtime'),
        output: join(canonicalRoot, 'output'),
        evidence: join(canonicalRoot, 'evidence')
      }
      for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true, mode: 0o700 })
      // 当前 profile 只暂存 runner；A2 的脚本只依赖 Node 内建模块，宿主库暂不进入沙箱读根。
      let profile: string
      try {
        profile = buildSandboxProfile({
          runRoot: canonicalRoot,
          nodePath: runtime.path,
          extraReadPaths: extraReadPaths.paths
        })
      } catch {
        throw new SandboxFailure('SANDBOX_PROFILE_INVALID', 'profile', 'failed')
      }
      writeFileSync(join(canonicalRoot, 'profile.sbpl'), profile)
      inputHashes = await stageInputFiles(deps, input, dirs.input)
      const scriptName = input.script.language === 'typescript' ? 'main.ts' : 'main.js'
      const entry = join(dirs.script, scriptName)
      writeFileSync(entry, input.script.source)
      writeFileSync(join(dirs.runtime, 'runner.mjs'), RUNNER_SOURCE)
      if (input.signal.aborted) {
        throw new SandboxFailure('SANDBOX_SCRIPT_FAILED', 'aborted', 'failed')
      }

      const deadlineMs = resolveRunnerDeadline(deps.runnerDeadlineMs, timeoutMs)
      const env = sandboxChildEnv({
        runtime,
        canonicalRoot,
        outputDir: dirs.output,
        entry,
        deadlineMs
      })

      let child: ChildProcess
      try {
        child = spawnImpl(
          SANDBOX_EXEC,
          [
            '-f',
            join(canonicalRoot, 'profile.sbpl'),
            runtime.path,
            ...buildNodeArgs({
              runRoot: canonicalRoot,
              maxOldSpaceMb: MAX_HEAP_MB,
              extraReadPaths: extraReadPaths.paths
            }),
            join(dirs.runtime, 'runner.mjs')
          ],
          { detached: true, env, cwd: canonicalRoot, stdio: ['ignore', 'pipe', 'pipe'] }
        )
      } catch {
        throw new SandboxFailure('SANDBOX_SCRIPT_FAILED', 'spawn_failed', 'failed')
      }

      const outcome = await waitForChild(child, timeoutMs, input.signal, {
        intervalMs: LIMIT_WATCHDOG_MS,
        check: () => treeLimitViolation(dirs)
      })
      exitCode = outcome.exitCode
      exitSignal = outcome.signal
      stdoutDigest = outcome.stdout.digest()
      stderrDigest = outcome.stderr.digest()
      stderrPreview = outcome.stderr.preview(SANDBOX_STDERR_PREVIEW_BYTES)
      if (outcome.termination === 'limit') {
        throw new SandboxFailure(
          'SANDBOX_LIMIT_EXCEEDED',
          outcome.limitDetail ?? 'tree_limits',
          'limit_exceeded'
        )
      }
      if (outcome.termination === 'timeout') {
        throw new SandboxFailure('SANDBOX_TIMEOUT', 'timeout', 'timeout')
      }
      if (outcome.termination === 'abort') {
        throw new SandboxFailure('SANDBOX_SCRIPT_FAILED', 'aborted', 'failed')
      }
      // runner 的自截止先于宿主定时器触发时以 124 退出；与宿主超时同语义。
      if (outcome.exitCode === 124 && outcome.signal === null) {
        throw new SandboxFailure('SANDBOX_TIMEOUT', 'runner_deadline', 'timeout')
      }
      if (outcome.exitCode !== 0 || outcome.signal !== null) {
        const detail =
          outcome.signal !== null ? `signal:${outcome.signal}` : `exit:${outcome.exitCode ?? 'unknown'}`
        throw new SandboxFailure('SANDBOX_SCRIPT_FAILED', detail, 'failed')
      }
      // close 与 abort 可能在同一轮事件循环到达；写入证据前再确认一次取消。
      if (input.signal.aborted) {
        throw new SandboxFailure('SANDBOX_SCRIPT_FAILED', 'aborted', 'failed')
      }
      const treeViolation = treeLimitViolation(dirs)
      if (treeViolation !== null) {
        throw new SandboxFailure('SANDBOX_LIMIT_EXCEEDED', treeViolation, 'limit_exceeded')
      }

      const evidence = readEvidence(join(dirs.evidence, 'result.json'))
      const verified = verifyOutputs(evidence.outputs, dirs.output)
      const manifest = await ingestOutputs(verified, evidence.notes, sandboxRunId)
      manifestJson = await storeEvidence(
        manifest,
        {
          runId: input.runId,
          sandboxRunId,
          profileVersion,
          runtimeVersion,
          ...(input.toolCallId === undefined ? {} : { toolCallId: input.toolCallId })
        },
        evidence.metrics
      )
      const durationMs = Date.now() - startedAt
      record('succeeded', durationMs)
      return { ok: true, manifest, durationMs, exitCode: 0 }
    } catch (error) {
      const failure =
        error instanceof SandboxFailure
          ? error
          : new SandboxFailure('SANDBOX_SCRIPT_FAILED', 'internal', 'failed')
      const durationMs = Date.now() - startedAt
      record(failure.status, durationMs)
      return sandboxFailureResult({
        code: failure.code,
        detail: failure.detail,
        stderrPreview,
        durationMs,
        exitCode,
        signal: exitSignal
      })
    } finally {
      if (runRoot !== null && process.env.AGENT2LIVE_SANDBOX_KEEP_RUNS !== '1') {
        try {
          await removeTree(runRoot)
          await removeEmptyParents(runRoot)
        } catch {
          // 清理失败不能替换已经确定的运行结果。
        }
      }
    }
  }

  return { availability, run }
}
