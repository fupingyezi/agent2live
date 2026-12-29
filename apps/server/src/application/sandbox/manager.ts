import type { spawn } from 'node:child_process'
import type Database from 'better-sqlite3'
import { lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'
import { type ArtifactStore, type Clock, type IdGenerator } from '@agent2live/agent-runtime'
import {
  SANDBOX_MAX_OUTPUT_FILES,
  SANDBOX_MAX_OUTPUT_FILE_BYTES,
  SANDBOX_TIMEOUT_MS,
  SANDBOX_MAX_TOTAL_BYTES,
  SANDBOX_OUTPUT_NAME,
  sandboxManifestSchema,
  type SandboxAvailability,
  type SandboxBackend,
  type SandboxInputFile,
  type SandboxManifest,
  type SandboxRunInput,
  type SandboxRunResult
} from './backend'
import { sha256Hex } from '@agent2live/contracts'
import type { AssetService } from '../../platform/services/assets'
import {
  collectNodeSandboxGarbage,
  withNodeSandboxWorkspace,
  validateNodeSandboxPath,
  resolveNodeRuntime,
  resolveExtraReadPaths,
  probeNodeSandbox,
  unavailableNodeSandbox,
  realpathIfExists,
  deriveSandboxProfileVersion,
  writeNodeSandboxProfile,
  executeNodeSandbox,
  NodeSandboxSpawnError,
  type NodeSandboxDirs
} from '@agent2live/sandbox-runtime'
export { MAX_LOG_BYTES, MAX_HEAP_MB } from '@agent2live/sandbox-runtime'
import { RUNNER_SOURCE, RUNNER_VERSION } from './runner-source'

export const MAX_OUTPUT_FILES = SANDBOX_MAX_OUTPUT_FILES
export const MAX_OUTPUT_BYTES = SANDBOX_MAX_TOTAL_BYTES
export const MAX_OUTPUT_FILE_BYTES = SANDBOX_MAX_OUTPUT_FILE_BYTES
export const DEFAULT_TIMEOUT_MS = SANDBOX_TIMEOUT_MS

const SANDBOX_RUNNER_MODEL_REF = 'sandbox-runner'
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

/** 将进程退出、取消及目录限制转换为宿主业务错误，只有成功才能进入证据入库。 */
function requireSuccessfulExecution(
  outcome: Awaited<ReturnType<typeof executeNodeSandbox>>,
  signal: AbortSignal,
  dirs: NodeSandboxDirs
): void {
  if (outcome.termination === 'limit') {
    throw new SandboxFailure('SANDBOX_LIMIT_EXCEEDED', outcome.limitDetail ?? 'tree_limits', 'limit_exceeded')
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
  if (signal.aborted) {
    throw new SandboxFailure('SANDBOX_SCRIPT_FAILED', 'aborted', 'failed')
  }
  const treeViolation = treeLimitViolation(dirs)
  if (treeViolation !== null) {
    throw new SandboxFailure('SANDBOX_LIMIT_EXCEEDED', treeViolation, 'limit_exceeded')
  }
}

class TreeLimit extends Error {
  constructor(readonly detail: string) {
    super(detail)
    this.name = 'TreeLimit'
  }
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === code
}

function isForeignKeyConstraint(error: unknown): boolean {
  return error instanceof Error && (error as { code?: unknown }).code === 'SQLITE_CONSTRAINT_FOREIGNKEY'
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
function treeLimitViolation(dirs: NodeSandboxDirs): string | null {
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
  let garbageCollection: Promise<void> | null = null

  function ensureStartupGc(): Promise<void> {
    if (garbageCollection === null) {
      garbageCollection = collectNodeSandboxGarbage(deps.dataDir)
    }
    return garbageCollection
  }

  async function availability(): Promise<SandboxAvailability> {
    const runtime = resolveNodeRuntime(deps)
    await ensureStartupGc()
    if (platform !== 'darwin') return unavailableNodeSandbox(`platform ${platform} is not darwin`, runtime)
    try {
      if (deps.probe !== undefined) return await deps.probe()
      return await probeNodeSandbox(runtime, platform, deps.spawnImpl)
    } catch {
      return unavailableNodeSandbox('sandbox probe failed', runtime)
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
      const invalidPath = validateNodeSandboxPath(baseDir, input.runId, sandboxRunId)
      if (invalidPath !== null) {
        throw new SandboxFailure('SANDBOX_PROFILE_INVALID', invalidPath, 'failed')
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

      const callId = sandboxRunId
      return await withNodeSandboxWorkspace(baseDir, input.runId, callId, async (workspace) => {
        const { dirs } = workspace
        try {
          writeNodeSandboxProfile(workspace, runtime, extraReadPaths.paths)
        } catch {
          throw new SandboxFailure('SANDBOX_PROFILE_INVALID', 'profile', 'failed')
        }
        inputHashes = await stageInputFiles(deps, input, dirs.input)
        const scriptName = input.script.language === 'typescript' ? 'main.ts' : 'main.js'
        const entry = join(dirs.script, scriptName)
        writeFileSync(entry, input.script.source)
        writeFileSync(join(dirs.runtime, 'runner.mjs'), RUNNER_SOURCE)
        if (input.signal.aborted) {
          throw new SandboxFailure('SANDBOX_SCRIPT_FAILED', 'aborted', 'failed')
        }

        const deadlineMs = resolveRunnerDeadline(deps.runnerDeadlineMs, timeoutMs)
        const outcome = await executeNodeSandbox({
          workspace,
          runtime,
          extraReadPaths: extraReadPaths.paths,
          entry,
          deadlineMs,
          timeoutMs,
          ...(deps.spawnImpl ? { spawnImpl: deps.spawnImpl } : {}),
          signal: input.signal,
          watch: { intervalMs: LIMIT_WATCHDOG_MS, check: () => treeLimitViolation(dirs) }
        })
        exitCode = outcome.exitCode
        exitSignal = outcome.signal
        stdoutDigest = outcome.stdout.digest()
        stderrDigest = outcome.stderr.digest()
        stderrPreview = outcome.stderr.preview(SANDBOX_STDERR_PREVIEW_BYTES)
        requireSuccessfulExecution(outcome, input.signal, dirs)

        const evidence = readEvidence(join(dirs.evidence, 'result.json'))
        const verified = verifyOutputs(evidence.outputs, dirs.output)
        const manifest = await ingestOutputs(verified, evidence.notes, callId)
        manifestJson = await storeEvidence(
          manifest,
          {
            runId: input.runId,
            sandboxRunId: callId,
            profileVersion,
            runtimeVersion,
            ...(input.toolCallId === undefined ? {} : { toolCallId: input.toolCallId })
          },
          evidence.metrics
        )
        const durationMs = Date.now() - startedAt
        record('succeeded', durationMs)
        return { ok: true, manifest, durationMs, exitCode: 0 }
      })
    } catch (error) {
      const failure =
        error instanceof SandboxFailure
          ? error
          : new SandboxFailure(
              'SANDBOX_SCRIPT_FAILED',
              error instanceof NodeSandboxSpawnError ? 'spawn_failed' : 'internal',
              'failed'
            )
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
    }
  }

  return { availability, run }
}
