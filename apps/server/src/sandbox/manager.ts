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
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import {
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
import type { AssetService } from '../services/assets'
import { PROFILE_VERSION, buildNodeArgs, buildSandboxProfile } from './profile'
import { RUNNER_SOURCE, RUNNER_VERSION } from './runner-source'

export const MAX_OUTPUT_FILES = 8
export const MAX_OUTPUT_BYTES = 32 * 1024 * 1024
export const MAX_LOG_BYTES = 64 * 1024
export const MAX_HEAP_MB = 512
export const DEFAULT_TIMEOUT_MS = 120_000

const SANDBOX_EXEC = '/usr/bin/sandbox-exec'
const PROBE_CACHE_MS = 60_000
const PROBE_TIMEOUT_MS = 15_000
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
}

interface NodeRuntime {
  path: string
  electronAsNode: boolean
}

interface ChildOutcome {
  termination: 'timeout' | 'abort' | null
  exitCode: number | null
  signal: string | null
  stdout: LogCollector
  stderr: LogCollector
}

export interface SandboxManagerDeps {
  dataDir: string
  db: Database.Database
  clock: Clock
  assets: Pick<AssetService, 'openContent' | 'ingestGenerated'>
  ids: IdGenerator
  artifacts?: ArtifactStore
  platform?: NodeJS.Platform
  nodePath?: string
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

function resolveNodeRuntime(override: string | undefined): NodeRuntime {
  if (override !== undefined && override.length > 0) {
    return { path: realpathIfExists(override), electronAsNode: false }
  }
  const fromEnv = process.env.AGENT2LIVE_SANDBOX_NODE
  if (fromEnv !== undefined && fromEnv.length > 0) {
    return { path: realpathIfExists(fromEnv), electronAsNode: false }
  }
  const electron = typeof (process.versions as { electron?: unknown }).electron === 'string'
  return { path: realpathIfExists(process.execPath), electronAsNode: electron }
}

function clampTimeout(value: number): number {
  const requested = Number.isFinite(value) ? Math.floor(value) : DEFAULT_TIMEOUT_MS
  return Math.min(Math.max(requested, 1), DEFAULT_TIMEOUT_MS)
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

function unavailable(reason: string): SandboxAvailability {
  return { available: false, backend: 'unavailable', profileVersion: PROFILE_VERSION, reason }
}

async function runProbeChild(
  spawnImpl: typeof spawn,
  args: string[],
  cwd: string,
  env: Record<string, string>
): Promise<{ code: number | null; stdout: string }> {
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
      resolvePromise({ code: null, stdout: '' })
      return
    }
    let stdout = ''
    let settled = false
    let timer: NodeJS.Timeout | null = null
    const finish = (code: number | null): void => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      resolvePromise({ code, stdout })
    }
    timer = setTimeout(() => {
      killProcessGroup(child)
    }, PROBE_TIMEOUT_MS)
    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (stdout.length >= MAX_LOG_BYTES) return
      stdout += chunk.toString()
    })
    child.stderr?.on('data', () => undefined)
    child.on('close', (code) => finish(code))
    child.on('error', () => finish(null))
  })
}

async function probeOnce(
  runtime: NodeRuntime,
  platform: NodeJS.Platform,
  spawnImpl: typeof spawn
): Promise<SandboxAvailability> {
  if (platform !== 'darwin') return unavailable(`platform ${platform} is not darwin`)
  if (runtime.path.includes(',')) return unavailable('sandbox node path contains a comma')
  if (!isExecutable(SANDBOX_EXEC)) return unavailable('sandbox-exec is not executable')
  if (!existsSync(runtime.path)) return unavailable('sandbox node runtime is missing')
  const base = realpathIfExists(tmpdir())
  let root: string | null = null
  try {
    root = mkdtempSync(join(base, 'a2l-sandbox-probe-'))
    if (root.includes(',')) return unavailable('sandbox probe path contains a comma')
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
      buildSandboxProfile({ runRoot: root, nodePath: runtime.path, extraReadPaths: [] })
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
      ...buildNodeArgs({ runRoot: root!, maxOldSpaceMb: MAX_HEAP_MB }),
      entry
    ]
    const smokeEntry = join(dirs.script, 'main.mjs')
    writeFileSync(smokeEntry, "process.stdout.write('ok')\n")
    const smoke = await runProbeChild(spawnImpl, argsFor(smokeEntry), root, env)
    if (smoke.code !== 0 || !smoke.stdout.includes('ok')) return unavailable('sandbox smoke test failed')
    const violationEntry = join(dirs.script, 'violation.cjs')
    writeFileSync(violationEntry, "require('node:fs').readFileSync('/etc/passwd')\n")
    const violation = await runProbeChild(spawnImpl, argsFor(violationEntry), root, env)
    if (violation.code === 0) return unavailable('sandbox isolation probe was not denied')
    return { available: true, backend: 'macos-sandbox-exec', profileVersion: PROFILE_VERSION }
  } catch {
    return unavailable('sandbox probe failed')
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
  const key = `${platform}:${runtime.path}`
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

function verifyOutputs(outputs: SandboxEvidenceOutput[], outputDir: string): VerifiedOutput[] {
  const claimedTotal = outputs.reduce((sum, output) => sum + output.bytes, 0)
  if (claimedTotal > MAX_OUTPUT_BYTES) {
    throw new SandboxFailure('SANDBOX_LIMIT_EXCEEDED', 'output_bytes', 'limit_exceeded')
  }
  let total = 0
  const verified: VerifiedOutput[] = []
  for (const output of outputs) {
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

function waitForChild(child: ChildProcess, timeoutMs: number, signal: AbortSignal): Promise<ChildOutcome> {
  return new Promise((resolvePromise, rejectPromise) => {
    const stdout = createLogCollector()
    const stderr = createLogCollector()
    let termination: ChildOutcome['termination'] = null
    let settled = false
    let timer: NodeJS.Timeout | null = null
    let onAbort = (): void => undefined
    const settle = (outcome: ChildOutcome): void => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      resolvePromise(outcome)
    }
    const fail = (error: unknown): void => {
      if (settled) return
      settled = true
      if (timer !== null) clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      rejectPromise(error)
    }
    const terminate = (reason: 'timeout' | 'abort'): void => {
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
      settle({ termination, exitCode: code, signal: closeSignal, stdout, stderr })
    })
    timer = setTimeout(() => terminate('timeout'), timeoutMs)
    // 极端情况下 close 可能在注册回调时同步到达；此时不再挂 abort 监听，也不再保留定时器。
    if (settled) {
      clearTimeout(timer)
      timer = null
    } else {
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) terminate('abort')
    }
  })
}

export function createMacSandboxManager(deps: SandboxManagerDeps): SandboxBackend {
  const platform = deps.platform ?? process.platform
  const spawnImpl = deps.spawnImpl ?? spawn

  async function availability(): Promise<SandboxAvailability> {
    if (platform !== 'darwin') {
      return unavailable(`platform ${platform} is not darwin`)
    }
    try {
      if (deps.probe !== undefined) return await deps.probe()
      return await defaultProbe(resolveNodeRuntime(deps.nodePath), platform, spawnImpl)
    } catch {
      return unavailable('sandbox probe failed')
    }
  }

  function stageInputs(files: SandboxInputFile[], inputDir: string): InputHash[] {
    const seen = new Set<string>()
    const hashes: InputHash[] = []
    for (const file of files) {
      if (!SANDBOX_OUTPUT_NAME.test(file.name) || isDotSegment(file.name) || seen.has(file.name)) {
        throw new SandboxFailure('SANDBOX_PROFILE_INVALID', 'input_name', 'failed')
      }
      seen.add(file.name)
      let bytes: Buffer
      try {
        bytes = deps.assets.openContent(file.assetId).bytes
      } catch {
        throw new SandboxFailure('SANDBOX_PROFILE_INVALID', 'input_asset', 'failed')
      }
      writeFileSync(join(inputDir, file.name), bytes, { mode: 0o400 })
      hashes.push({ name: file.name, sha256: sha256Hex(bytes) })
    }
    return hashes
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
          modelRef: PROFILE_VERSION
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
    runId: string,
    sandboxRunId: string,
    metrics: SandboxEvidence['metrics']
  ): Promise<string> {
    let evidenceArtifactId: string | null = null
    if (deps.artifacts !== undefined) {
      try {
        const stored = await deps.artifacts.put({
          runId,
          kind: 'evidence',
          mediaType: 'application/json',
          bytes: Buffer.from(JSON.stringify(manifest), 'utf8'),
          meta: { sandboxRunId, profileVersion: PROFILE_VERSION }
        })
        evidenceArtifactId = stored.artifactId
      } catch {
        // evidence 只是运行结论的附属物；存储失败不回滚已经验证并入库的产物。
        evidenceArtifactId = null
      }
    }
    const extension: Record<string, unknown> = {}
    if (evidenceArtifactId !== null) extension.evidenceArtifactId = evidenceArtifactId
    const heapUsedBytes = metrics?.heapUsedBytes
    if (typeof heapUsedBytes === 'number') extension.metrics = { heapUsedBytes }
    if (Object.keys(extension).length === 0) return JSON.stringify(manifest)
    return JSON.stringify({ ...manifest, ...extension })
  }

  async function run(input: SandboxRunInput): Promise<SandboxRunResult> {
    const startedAt = Date.now()
    const scriptHash = sha256Hex(input.script.source)
    let sandboxRunId: string | null = null
    let runRoot: string | null = null
    let backend = platform === 'darwin' ? 'macos-sandbox-exec' : 'unavailable'
    let profileVersion = PROFILE_VERSION
    let exitCode: number | null = null
    let exitSignal: string | null = null
    let stdoutDigest: string | null = null
    let stderrDigest: string | null = null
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
      } catch {
        // 运行行只作观测：父 run 行缺失或存储暂时失败时，沙箱的真实结果不能被反向改写。
      }
    }

    try {
      sandboxRunId = deps.ids.next('agentSandboxRun')
      const runtime = resolveNodeRuntime(deps.nodePath)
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
      if (!state.available) {
        throw new SandboxFailure('SANDBOX_UNAVAILABLE', state.reason ?? 'unavailable', 'unavailable')
      }
      if (input.signal.aborted) {
        throw new SandboxFailure('SANDBOX_SCRIPT_FAILED', 'aborted', 'failed')
      }

      runRoot = composedRoot
      mkdirSync(composedRoot, { recursive: true, mode: 0o700 })
      // Node 的 permission 模型会 realpath 入口与各根；符号链接祖先会让受限读取越过允许的子路径。
      const canonicalRoot = realpathSync(composedRoot)
      if (canonicalRoot.includes(',')) {
        throw new SandboxFailure('SANDBOX_PROFILE_INVALID', 'run_root', 'failed')
      }
      runRoot = canonicalRoot
      const dirs = {
        input: join(canonicalRoot, 'input'),
        script: join(canonicalRoot, 'script'),
        runtime: join(canonicalRoot, 'runtime'),
        output: join(canonicalRoot, 'output'),
        evidence: join(canonicalRoot, 'evidence')
      }
      for (const dir of Object.values(dirs)) mkdirSync(dir, { recursive: true, mode: 0o700 })
      let profile: string
      try {
        profile = buildSandboxProfile({
          runRoot: canonicalRoot,
          nodePath: runtime.path,
          extraReadPaths: []
        })
      } catch {
        throw new SandboxFailure('SANDBOX_PROFILE_INVALID', 'profile', 'failed')
      }
      writeFileSync(join(canonicalRoot, 'profile.sbpl'), profile)
      inputHashes = stageInputs(input.inputs, dirs.input)
      const scriptName = input.script.language === 'typescript' ? 'main.ts' : 'main.js'
      const entry = join(dirs.script, scriptName)
      writeFileSync(entry, input.script.source)
      writeFileSync(join(dirs.runtime, 'runner.mjs'), RUNNER_SOURCE)
      if (input.signal.aborted) {
        throw new SandboxFailure('SANDBOX_SCRIPT_FAILED', 'aborted', 'failed')
      }

      const env: Record<string, string> = {
        PATH: '/usr/bin:/bin',
        HOME: canonicalRoot,
        TMPDIR: dirs.output,
        A2L_RUN_ROOT: canonicalRoot,
        A2L_ENTRY: entry
      }
      if (runtime.electronAsNode) env.ELECTRON_RUN_AS_NODE = '1'

      let child: ChildProcess
      try {
        child = spawnImpl(
          SANDBOX_EXEC,
          [
            '-f',
            join(canonicalRoot, 'profile.sbpl'),
            runtime.path,
            ...buildNodeArgs({ runRoot: canonicalRoot, maxOldSpaceMb: MAX_HEAP_MB }),
            join(dirs.runtime, 'runner.mjs')
          ],
          { detached: true, env, cwd: canonicalRoot, stdio: ['ignore', 'pipe', 'pipe'] }
        )
      } catch {
        throw new SandboxFailure('SANDBOX_SCRIPT_FAILED', 'spawn_failed', 'failed')
      }

      const outcome = await waitForChild(child, clampTimeout(input.timeoutMs), input.signal)
      exitCode = outcome.exitCode
      exitSignal = outcome.signal
      stdoutDigest = outcome.stdout.digest()
      stderrDigest = outcome.stderr.digest()
      if (outcome.termination === 'timeout') {
        throw new SandboxFailure('SANDBOX_TIMEOUT', 'timeout', 'timeout')
      }
      if (outcome.termination === 'abort') {
        throw new SandboxFailure('SANDBOX_SCRIPT_FAILED', 'aborted', 'failed')
      }
      if (outcome.exitCode !== 0 || outcome.signal !== null) {
        const detail =
          outcome.signal !== null ? `signal:${outcome.signal}` : `exit:${outcome.exitCode ?? 'unknown'}`
        throw new SandboxFailure('SANDBOX_SCRIPT_FAILED', detail, 'failed')
      }

      const evidence = readEvidence(join(dirs.evidence, 'result.json'))
      const verified = verifyOutputs(evidence.outputs, dirs.output)
      const manifest = await ingestOutputs(verified, evidence.notes, sandboxRunId)
      manifestJson = await storeEvidence(manifest, input.runId, sandboxRunId, evidence.metrics)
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
      return {
        ok: false,
        code: failure.code,
        detail: failure.detail,
        durationMs,
        exitCode,
        signal: exitSignal
      }
    } finally {
      if (runRoot !== null && process.env.AGENT2LIVE_SANDBOX_KEEP_RUNS !== '1') {
        rmSync(runRoot, { recursive: true, force: true })
      }
    }
  }

  return { availability, run }
}
