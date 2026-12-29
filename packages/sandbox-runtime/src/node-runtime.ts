import { spawn, type ChildProcess } from 'node:child_process'
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { buildNodeArgs, buildSandboxProfile, deriveSandboxProfileVersion } from './platform/darwin'
import { killProcessGroup, waitForChild, MAX_LOG_BYTES } from './process'
import type { NodeSandboxWorkspace } from './node-workspace'
import { beginExecutionLease } from './execution-lease'

export const MAX_HEAP_MB = 512
const SANDBOX_EXEC = '/usr/bin/sandbox-exec'
const PROBE_CACHE_MS = 60_000
const PROBE_TIMEOUT_MS = 15_000

export interface NodeSandboxAvailability {
  available: boolean
  backend: string
  profileVersion: string
  runtimeVersion?: string
  reason?: string
}
export interface NodeRuntime {
  path: string
  electronAsNode: boolean
}

export function realpathIfExists(path: string): string {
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

export function resolveNodeRuntime(deps: {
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

export function resolveExtraReadPaths(runtime: NodeRuntime): { paths: string[]; reason: string | null } {
  if (!runtime.electronAsNode) return { paths: [], reason: null }
  const framework = electronFrameworkRoot(runtime.path)
  if (framework === null) return { paths: [], reason: 'electron framework root is missing' }
  // Node 的 --allow-fs-read 以逗号分隔多个根，路径中的逗号会扩大授权范围。
  if (framework.includes(',')) return { paths: [], reason: 'sandbox read root contains a comma' }
  return { paths: [framework], reason: null }
}

export function unavailableNodeSandbox(reason: string, runtime?: NodeRuntime): NodeSandboxAvailability {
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

function buildProbeInvocation(root: string, runtime: NodeRuntime, extraReadPaths: string[]) {
  const env: Record<string, string> = {
    PATH: '/usr/bin:/bin',
    HOME: root,
    TMPDIR: join(root, 'output'),
    A2L_RUN_ROOT: root
  }
  if (runtime.electronAsNode) env.ELECTRON_RUN_AS_NODE = '1'
  const argsFor = (entry: string): string[] => [
    '-f',
    join(root, 'profile.sbpl'),
    runtime.path,
    ...buildNodeArgs({
      runRoot: root,
      maxOldSpaceMb: MAX_HEAP_MB,
      extraReadPaths: extraReadPaths
    }),
    entry
  ]
  return { env, argsFor }
}

async function probeOnce(
  runtime: NodeRuntime,
  platform: NodeJS.Platform,
  spawnImpl: typeof spawn
): Promise<NodeSandboxAvailability> {
  if (platform !== 'darwin') return unavailableNodeSandbox(`platform ${platform} is not darwin`, runtime)
  if (runtime.path.includes(',')) {
    return unavailableNodeSandbox('sandbox node path contains a comma', runtime)
  }
  if (!isExecutable(SANDBOX_EXEC)) return unavailableNodeSandbox('sandbox-exec is not executable', runtime)
  if (!existsSync(runtime.path)) return unavailableNodeSandbox('sandbox node runtime is missing', runtime)
  const extra = resolveExtraReadPaths(runtime)
  if (extra.reason !== null) return unavailableNodeSandbox(extra.reason, runtime)
  const base = realpathIfExists(tmpdir())
  let root: string | null = null
  try {
    root = mkdtempSync(join(base, 'a2l-sandbox-probe-'))
    if (root.includes(',')) return unavailableNodeSandbox('sandbox probe path contains a comma', runtime)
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
    const { env, argsFor } = buildProbeInvocation(root, runtime, extra.paths)
    const smokeEntry = join(dirs.script, 'main.mjs')
    writeFileSync(smokeEntry, "process.stdout.write('ok ' + process.versions.node + '\\n')\n")
    const smoke = await runProbeChild(spawnImpl, argsFor(smokeEntry), root, env)
    const version = /^ok (\S+)/.exec(smoke.stdout.trim())
    if (smoke.code !== 0 || version === null) {
      return unavailableNodeSandbox(probeFailure('sandbox smoke test failed', smoke.stderr), runtime)
    }
    const runtimeVersion = version[1]!
    const violationEntry = join(dirs.script, 'violation.cjs')
    writeFileSync(violationEntry, "require('node:fs').readFileSync('/etc/passwd')\n")
    const violation = await runProbeChild(spawnImpl, argsFor(violationEntry), root, env)
    // 探测子进程必须以非零状态或信号结束才算被拒绝；null 退出可能只是启动失败。
    const denied = violation.signal !== null || (violation.code !== null && violation.code !== 0)
    if (!denied) {
      return unavailableNodeSandbox(
        probeFailure('sandbox isolation probe was not denied', violation.stderr),
        runtime
      )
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
    return unavailableNodeSandbox('sandbox probe failed', runtime)
  } finally {
    if (root !== null) rmSync(root, { recursive: true, force: true })
  }
}

const probeCache = new Map<string, { at: number; value: NodeSandboxAvailability }>()

export async function probeNodeSandbox(
  runtime: NodeRuntime,
  platform: NodeJS.Platform,
  spawnImpl: typeof spawn = spawn
): Promise<NodeSandboxAvailability> {
  const key = `${platform}:${runtime.path}:${runtime.electronAsNode ? 'electron' : 'node'}`
  const cached = probeCache.get(key)
  const now = Date.now()
  if (cached !== undefined && now - cached.at < PROBE_CACHE_MS) return cached.value
  const value = await probeOnce(runtime, platform, spawnImpl)
  probeCache.set(key, { at: now, value })
  return value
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

export function buildNodeSandboxInvocation(input: {
  workspace: NodeSandboxWorkspace
  runtime: NodeRuntime
  extraReadPaths: string[]
  entry: string
  deadlineMs: number
}) {
  const { root, dirs } = input.workspace
  return {
    executable: SANDBOX_EXEC,
    args: [
      '-f',
      join(root, 'profile.sbpl'),
      input.runtime.path,
      ...buildNodeArgs({ runRoot: root, maxOldSpaceMb: MAX_HEAP_MB, extraReadPaths: input.extraReadPaths }),
      join(dirs.runtime, 'runner.mjs')
    ],
    options: {
      detached: true,
      env: sandboxChildEnv({
        runtime: input.runtime,
        canonicalRoot: root,
        outputDir: dirs.output,
        entry: input.entry,
        deadlineMs: input.deadlineMs
      }),
      cwd: root,
      stdio: ['ignore', 'pipe', 'pipe'] as ['ignore', 'pipe', 'pipe']
    }
  }
}

export function writeNodeSandboxProfile(
  workspace: NodeSandboxWorkspace,
  runtime: NodeRuntime,
  extraReadPaths: string[]
) {
  writeFileSync(
    join(workspace.root, 'profile.sbpl'),
    buildSandboxProfile({
      runRoot: workspace.root,
      nodePath: runtime.path,
      extraReadPaths
    })
  )
}

export class NodeSandboxSpawnError extends Error {
  constructor() {
    super('sandbox spawn failed')
  }
}

export async function executeNodeSandbox(
  input: Parameters<typeof buildNodeSandboxInvocation>[0] & {
    spawnImpl?: typeof spawn
    timeoutMs: number
    signal: AbortSignal
    watch?: { intervalMs: number; check: () => string | null }
  }
) {
  const invocation = buildNodeSandboxInvocation(input)
  const lease = beginExecutionLease(input.workspace.root)
  let child: ChildProcess
  try {
    child = (input.spawnImpl ?? spawn)(invocation.executable, invocation.args, invocation.options)
  } catch {
    lease.release()
    throw new NodeSandboxSpawnError()
  }
  const outcome = waitForChild(child, input.timeoutMs, input.signal, input.watch)
  try {
    lease.record(child.pid)
  } catch {
    killProcessGroup(child)
    await outcome.catch(() => undefined)
    throw new NodeSandboxSpawnError()
  }
  try {
    const result = await outcome
    // The restricted profile forbids child processes; close is the end of this execution.
    lease.release()
    return result
  } catch (error) {
    if (child.pid === undefined) lease.release()
    else killProcessGroup(child)
    throw error
  }
}
