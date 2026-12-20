import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

/** Cubism Core 由用户本地提供；真实门禁必须先确认运行时文件存在。 */
export const CUBISM_CORE_RELATIVE_PATH = 'apps/desktop/src/renderer/public/live2d/live2dcubismcore.min.js'

export const REAL_BINDER_EVIDENCE_RELATIVE_PATH = 'docs/plans/evidence/phase2/real-binder.json'

export const DEFAULT_GOLDEN_MOTION_GROUP = 'Idle'

/** 交付门禁要求的最小控制集合；运行时探针必须从这个真实模型读到同一组参数。 */
export const DEFAULT_GOLDEN_PARAMETER_IDS = [
  'ParamAngleX',
  'ParamAngleY',
  'ParamAngleZ',
  'ParamEyeLOpen',
  'ParamEyeROpen',
  'ParamMouthOpenY',
  'ParamBreath'
] as const

export type Psd2LiveBindingSource =
  | { mode: 'managed'; directory: string; launcher: string }
  | { mode: 'external'; url: string; token: string }

export interface RealBinderPrerequisites {
  repoRoot: string
  cubismCorePath: string
  psdPath: string
  psdSha256: string
  expectedPsdSha256: string
  source: Psd2LiveBindingSource
  /** 安装侧的 PSD2Live 版本；成功构建只冻结管线标记，真实版本必须从环境读取。 */
  psd2liveVersion: string
  expectedMotionGroups: readonly string[]
  expectedParameterIds: readonly string[]
}

export interface RealBinderMissingInput {
  input: string
  reason: string
}

export interface RealBinderInspection {
  prerequisites: RealBinderPrerequisites | null
  missing: RealBinderMissingInput[]
}

export interface RealBinderEvidenceFile {
  relativePath: string
  sizeBytes: number
  sha256: string
}

export type RealBinderEvidenceSource =
  | { mode: 'managed'; directory: string }
  | { mode: 'external'; endpoint: string }

export interface RealBinderEvidencePrerequisites {
  psdPath: string
  psdSha256: string
  expectedPsdSha256: string
  cubismCorePath: string
  source: RealBinderEvidenceSource
  psd2liveVersion: string
  expectedMotionGroups: string[]
  expectedParameterIds: string[]
}

export interface RealBinderEvidenceBuild {
  id: string
  status: string
  sourceKind: string
  binderVersion: string
  binderDurationMs: number | null
  inputHash: string
  inputManifest: Record<string, unknown>
  createdAt: number | string
  finishedAt: number | string | null
}

export interface RealBinderEvidenceModel {
  entry: string | null
  staticValidation: Record<string, unknown> | null
  outputFiles: RealBinderEvidenceFile[]
  probe: Record<string, unknown> | null
  stageValidation: Record<string, unknown> | null
}

export interface RealBinderEvidence {
  schemaVersion: 'live2d-real-binder-evidence/1'
  status: 'pass' | 'blocked' | 'failed'
  recordedAt: string
  startedAt: string
  finishedAt: string
  environment: { platform: string; arch: string; node: string }
  missing: string[]
  failure: string | null
  prerequisites: RealBinderEvidencePrerequisites | null
  build: RealBinderEvidenceBuild | null
  model: RealBinderEvidenceModel | null
  outcome: {
    versionStage: string | null
    handedOff: false
    petLoaded: false
  }
}

function text(value: string | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length === 0 ? null : trimmed
}

function splitList(value: string | null, fallback: readonly string[]): string[] {
  if (value === null) return [...fallback]
  const items = value
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0)
  return items.length === 0 ? [...fallback] : items
}

function inspectBinderSource(
  env: NodeJS.ProcessEnv,
  missing: RealBinderMissingInput[]
): Psd2LiveBindingSource | null {
  if (env['AGENT2LIVE_FAKE_BINDER']?.trim() === '1') {
    missing.push({
      input: 'AGENT2LIVE_FAKE_BINDER',
      reason: 'must be unset because the fake binder would replace the real PSD2Live export'
    })
  }
  const directory = text(env['PSD2LIVE_DIR'])
  if (directory !== null) return managedSource(directory, env, missing)
  const url = text(env['PSD2LIVE_MCP_URL'])
  const token = text(env['PSD2LIVE_MCP_TOKEN'])
  if (url === null && token === null) {
    missing.push({
      input: 'PSD2LIVE_DIR (or PSD2LIVE_MCP_URL + PSD2LIVE_MCP_TOKEN + AGENT2LIVE_ALLOW_EXTERNAL_MCP=1)',
      reason: 'no PSD2Live MCP source is configured'
    })
    return null
  }
  let usable = true
  if (url === null) {
    missing.push({ input: 'PSD2LIVE_MCP_URL', reason: 'required together with PSD2LIVE_MCP_TOKEN' })
    usable = false
  } else {
    let parsed: URL | null = null
    try {
      parsed = new URL(url)
    } catch {
      parsed = null
    }
    if (parsed === null || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
      missing.push({ input: 'PSD2LIVE_MCP_URL', reason: 'must be an http(s) MCP endpoint URL' })
      usable = false
    }
  }
  if (token === null) {
    missing.push({ input: 'PSD2LIVE_MCP_TOKEN', reason: 'required together with PSD2LIVE_MCP_URL' })
    usable = false
  }
  if (env['AGENT2LIVE_ALLOW_EXTERNAL_MCP']?.trim() !== '1') {
    missing.push({
      input: 'AGENT2LIVE_ALLOW_EXTERNAL_MCP=1',
      reason: 'the sidecar refuses external MCP endpoints without the explicit development switch'
    })
    usable = false
  }
  if (!usable || url === null || token === null) return null
  return { mode: 'external', url, token }
}

interface GoldenPsd {
  path: string
  sha256: string
  expectedSha256: string
}

function inspectGoldenPsd(env: NodeJS.ProcessEnv, missing: RealBinderMissingInput[]): GoldenPsd | null {
  const expected = text(env['AGENT2LIVE_GOLDEN_PSD_SHA256'])?.toLowerCase() ?? null
  if (expected === null || !/^[0-9a-f]{64}$/.test(expected)) {
    missing.push({
      input: 'AGENT2LIVE_GOLDEN_PSD_SHA256',
      reason: 'must be the 64-character sha256 of the fixed PSD'
    })
  }
  const raw = text(env['AGENT2LIVE_GOLDEN_PSD'])
  if (raw === null) {
    missing.push({ input: 'AGENT2LIVE_GOLDEN_PSD', reason: 'fixed PSD path is not set' })
    return null
  }
  const path = resolve(raw)
  const stat = statSync(path, { throwIfNoEntry: false })
  if (stat === undefined || !stat.isFile()) {
    missing.push({ input: 'AGENT2LIVE_GOLDEN_PSD', reason: `not a file: ${path}` })
    return null
  }
  const bytes = readFileSync(path)
  if (bytes.subarray(0, 4).toString('latin1') !== '8BPS') {
    missing.push({ input: 'AGENT2LIVE_GOLDEN_PSD', reason: `not a PSD document: ${path}` })
    return null
  }
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  if (expected !== null && /^[0-9a-f]{64}$/.test(expected) && sha256 !== expected) {
    missing.push({
      input: 'AGENT2LIVE_GOLDEN_PSD_SHA256',
      reason: `does not match ${path}; actual sha256 is ${sha256}`
    })
    return null
  }
  return { path, sha256, expectedSha256: expected ?? sha256 }
}

function readManagedVersion(directory: string, env: NodeJS.ProcessEnv): string | null {
  const override = text(env['PSD2LIVE_VERSION'])
  if (override !== null) return override
  try {
    const manifest = join(directory, 'psd2live-cli.json')
    if (statSync(manifest, { throwIfNoEntry: false })?.isFile())
      return (JSON.parse(readFileSync(manifest, 'utf8')) as { version: string }).version
    const gradle = readFileSync(join(directory, 'build.gradle.kts'), 'utf8')
    const match = /^version\s*=\s*"([^"]+)"/m.exec(gradle)
    const version = match?.[1]?.trim()
    if (version !== undefined && version.length > 0) return version
  } catch {
    // 自定义目录可能没有 Gradle 工程文件；此时由 PSD2LIVE_VERSION 显式补充版本。
  }
  return null
}

async function readExternalVersion(
  url: string,
  token: string
): Promise<{ version: string | null; error: string | null }> {
  const client = new Client({ name: 'agent2live-real-gate', version: '0.1.0' }, { capabilities: {} })
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { authorization: `Bearer ${token}` } }
  })
  try {
    await client.connect(transport, { timeout: 15_000 })
    const server = client.getServerVersion()
    const version = typeof server?.version === 'string' ? server.version.trim() : ''
    return { version: version.length === 0 ? null : version, error: null }
  } catch (error) {
    const reason = (error instanceof Error ? error.message : String(error))
      .split(token)
      .join('[REDACTED]')
      .slice(0, 160)
    return { version: null, error: reason }
  } finally {
    await client.close().catch(() => undefined)
  }
}

/**
 * 真实门禁的所有外部输入都在启动 Electron 之前一次收集完；缺失项合并成一条
 * BLOCKED 结论，避免先修一个变量再撞下一个。
 */
export async function inspectRealBinderPrerequisites(
  env: NodeJS.ProcessEnv = process.env,
  repoRoot: string = process.cwd()
): Promise<RealBinderInspection> {
  const missing: RealBinderMissingInput[] = []
  const cubismCorePath = join(repoRoot, CUBISM_CORE_RELATIVE_PATH)
  const coreStat = statSync(cubismCorePath, { throwIfNoEntry: false })
  if (coreStat === undefined || !coreStat.isFile() || coreStat.size === 0) {
    missing.push({
      input: 'Cubism Core',
      reason: `missing or empty at ${CUBISM_CORE_RELATIVE_PATH}`
    })
  }
  const source = inspectBinderSource(withSibling(env, repoRoot), missing)
  const psd = inspectGoldenPsd(env, missing)
  let psd2liveVersion: string | null = null
  if (source !== null) {
    if (source.mode === 'managed') {
      psd2liveVersion = readManagedVersion(source.directory, env)
      if (psd2liveVersion === null) {
        missing.push({
          input: 'PSD2LIVE_VERSION',
          reason: 'set PSD2LIVE_VERSION or provide a checkout with build.gradle.kts version'
        })
      }
    } else {
      const version = text(env['PSD2LIVE_VERSION'])
      if (version !== null) {
        psd2liveVersion = version
      } else {
        const probed = await readExternalVersion(source.url, source.token)
        psd2liveVersion = probed.version
        if (probed.version === null) {
          missing.push({
            input: 'PSD2LIVE_MCP_URL',
            reason: `MCP initialize failed: ${probed.error ?? 'server reported no version'}`
          })
        }
      }
    }
  }
  if (source === null || psd === null || psd2liveVersion === null || missing.length > 0) {
    return { prerequisites: null, missing }
  }
  return {
    prerequisites: {
      repoRoot,
      cubismCorePath,
      psdPath: psd.path,
      psdSha256: psd.sha256,
      expectedPsdSha256: psd.expectedSha256,
      source,
      psd2liveVersion,
      expectedMotionGroups: splitList(text(env['AGENT2LIVE_GOLDEN_MOTION_GROUPS']), [
        DEFAULT_GOLDEN_MOTION_GROUP
      ]),
      expectedParameterIds: splitList(text(env['AGENT2LIVE_GOLDEN_PARAMETERS']), DEFAULT_GOLDEN_PARAMETER_IDS)
    },
    missing
  }
}

export function blockedMessage(inspection: RealBinderInspection): string {
  const details = inspection.missing.map((entry) => `${entry.input} (${entry.reason})`).join('; ')
  return `BLOCKED: real PSD2Live gate prerequisites missing: ${details}`
}

/** 端点可能带一次性查询参数；证据只保留协议、主机与路径。 */
export function redactEndpoint(raw: string): string {
  try {
    const url = new URL(raw)
    return `${url.protocol}//${url.host}${url.pathname}`
  } catch {
    return '[invalid endpoint]'
  }
}

export function binderSourceSummary(source: Psd2LiveBindingSource): RealBinderEvidenceSource {
  return source.mode === 'managed'
    ? { mode: 'managed', directory: source.directory }
    : { mode: 'external', endpoint: redactEndpoint(source.url) }
}

function walkFiles(root: string): string[] {
  const files: string[] = []
  const walk = (directory: string): void => {
    const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
      left.name < right.name ? -1 : 1
    )
    for (const entry of entries) {
      const full = join(directory, entry.name)
      if (entry.isDirectory()) {
        walk(full)
        continue
      }
      if (entry.isFile()) files.push(full)
    }
  }
  walk(root)
  return files
}

/** 产物目录来自服务端预览解压；逐个文件的 hash 是真实导出的可复核证据。 */
export function collectBinderOutputFiles(directory: string): RealBinderEvidenceFile[] {
  const stat = statSync(directory, { throwIfNoEntry: false })
  if (stat === undefined || !stat.isDirectory()) return []
  return walkFiles(directory).map((file) => {
    const bytes = readFileSync(file)
    return {
      relativePath: relative(directory, file).split(sep).join('/'),
      sizeBytes: bytes.byteLength,
      sha256: createHash('sha256').update(bytes).digest('hex')
    }
  })
}

export function writeRealBinderEvidence(
  evidence: RealBinderEvidence,
  repoRoot: string = process.cwd()
): string {
  const path = join(repoRoot, REAL_BINDER_EVIDENCE_RELATIVE_PATH)
  mkdirSync(join(repoRoot, 'docs/plans/evidence/phase2'), { recursive: true })
  writeFileSync(path, `${JSON.stringify(evidence, null, 2)}\n`)
  return path
}

export function createRealBinderEvidence(
  input: {
    status: RealBinderEvidence['status']
    startedAt: string
    missing?: string[]
    failure?: string | null
    prerequisites?: RealBinderEvidencePrerequisites | null
    build?: RealBinderEvidenceBuild | null
    model?: RealBinderEvidenceModel | null
    versionStage?: string | null
  },
  now: () => Date = () => new Date()
): RealBinderEvidence {
  const recordedAt = now().toISOString()
  return {
    schemaVersion: 'live2d-real-binder-evidence/1',
    status: input.status,
    recordedAt,
    startedAt: input.startedAt,
    finishedAt: recordedAt,
    environment: { platform: process.platform, arch: process.arch, node: process.version },
    missing: input.missing ?? [],
    failure: input.failure ?? null,
    prerequisites: input.prerequisites ?? null,
    build: input.build ?? null,
    model: input.model ?? null,
    outcome: {
      versionStage: input.versionStage ?? null,
      handedOff: false,
      petLoaded: false
    }
  }
}

function managedSource(
  directory: string,
  env: NodeJS.ProcessEnv,
  missing: RealBinderMissingInput[]
): Psd2LiveBindingSource | null {
  const resolved = resolve(directory)
  const stat = statSync(resolved, { throwIfNoEntry: false })
  if (stat === undefined || !stat.isDirectory()) {
    missing.push({ input: 'PSD2LIVE_DIR', reason: `not a directory: ${resolved}` })
    return null
  }
  if (
    statSync(join(resolved, 'build.gradle.kts'), { throwIfNoEntry: false })?.isFile() ||
    statSync(join(resolved, 'bridge', 'Agent2LiveMcp.class'), { throwIfNoEntry: false })?.isFile()
  ) {
    return { mode: 'managed', directory: resolved, launcher: 'Agent2LiveMcp' }
  }
  const override = text(env['PSD2LIVE_MCP_COMMAND'])
  if (override !== null) {
    return { mode: 'managed', directory: resolved, launcher: override }
  }
  const launcher = join(resolved, process.platform === 'win32' ? 'psd2live-mcp.cmd' : 'psd2live-mcp')
  const launcherStat = statSync(launcher, { throwIfNoEntry: false })
  if (launcherStat === undefined || !launcherStat.isFile()) {
    missing.push({
      input: 'PSD2LIVE_DIR',
      reason: `launcher is missing at ${launcher}; set PSD2LIVE_MCP_COMMAND when using a custom launcher`
    })
    return null
  }
  return { mode: 'managed', directory: resolved, launcher }
}

function withSibling(env: NodeJS.ProcessEnv, repoRoot: string) {
  const sibling = resolve(repoRoot, '..', 'psd2live')
  return !env.PSD2LIVE_DIR &&
    !env.PSD2LIVE_MCP_URL &&
    statSync(join(sibling, 'build.gradle.kts'), { throwIfNoEntry: false })?.isFile()
    ? { ...env, PSD2LIVE_DIR: sibling }
    : env
}
