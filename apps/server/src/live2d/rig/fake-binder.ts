import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { AppError } from '../../errors'
import {
  BinderBuildError,
  type BinderAdapter,
  type BinderBuildRequest,
  type BinderEvidence,
  type BinderFile,
  type BinderFileDescriptor,
  type BinderResult
} from './binder'
import { LIVE2D_STANDARD_PARAMETERS } from './validation'

/** 伪 Binder 复制的模型家族固定标记；构建行与证据据此区分真实 PSD2Live 产物。 */
export const FAKE_BINDER_VERSION = 'fake-binder@1.0.0'

export const FAKE_BINDER_TARGET = 'Cubism 4.2'

export interface FakeBinderConfig {
  goldenDir: string
}

export interface FakeBinderEnvironment {
  [key: string]: string | undefined
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function descriptorOf(file: BinderFile): BinderFileDescriptor {
  return {
    relativePath: file.relativePath,
    sizeBytes: file.bytes.byteLength,
    sha256: file.sha256
  }
}

/** 路径只在 golden 根目录内有效；符号链接与越界相对路径都不能进入产物。 */
function contained(root: string, target: string): boolean {
  const rel = relative(root, target)
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)
}

async function findModelEntries(root: string): Promise<string[]> {
  const entries: string[] = []
  const walk = async (dir: string): Promise<void> => {
    const children = await readdir(dir, { withFileTypes: true })
    for (const child of children) {
      const full = join(dir, child.name)
      if (child.isDirectory()) {
        await walk(full)
        continue
      }
      if (child.isFile() && child.name.toLowerCase().endsWith('.model3.json')) entries.push(full)
    }
  }
  await walk(root)
  return entries.sort()
}

/**
 * 黄金模型目录必须在启动时就是可复制的完整家族：唯一 model3 入口、
 * 至少一份 moc3，且路径内没有符号链接。配置缺失时直接给出可定位的错误。
 */
export async function assertGoldenModelDir(rawDir: string): Promise<string> {
  const dir = resolve(rawDir)
  let info
  try {
    info = await lstat(dir)
  } catch {
    throw new Error(`AGENT2LIVE_GOLDEN_MODEL_DIR does not exist: ${dir}`)
  }
  if (info.isSymbolicLink()) {
    throw new Error(`AGENT2LIVE_GOLDEN_MODEL_DIR must not be a symbolic link: ${dir}`)
  }
  if (!info.isDirectory()) {
    throw new Error(`AGENT2LIVE_GOLDEN_MODEL_DIR is not a directory: ${dir}`)
  }
  const root = await realpath(dir)
  const entries = await findModelEntries(root)
  if (entries.length !== 1) {
    throw new Error(`AGENT2LIVE_GOLDEN_MODEL_DIR must contain exactly one .model3.json family: ${dir}`)
  }
  const hasMoc = await containsMoc3(root)
  if (!hasMoc) {
    throw new Error(`AGENT2LIVE_GOLDEN_MODEL_DIR has no .moc3 file: ${dir}`)
  }
  return root
}

async function containsMoc3(root: string): Promise<boolean> {
  let found = false
  const walk = async (dir: string): Promise<void> => {
    if (found) return
    const children = await readdir(dir, { withFileTypes: true })
    for (const child of children) {
      const full = join(dir, child.name)
      if (child.isDirectory()) {
        await walk(full)
        continue
      }
      if (child.isFile() && child.name.toLowerCase().endsWith('.moc3')) {
        found = true
        return
      }
    }
  }
  await walk(root)
  return found
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 集成链的模型家族来自通用 Cubism 导出，参数组通常只声明眨眼与口型。
 * 静态校验要求标准控制参数可被证明，因此在伪 Binder 的副本里补齐缺失的组 ID；
 * 只改声明元数据，不触碰 moc3、纹理或动作。
 */
export function ensureStandardParameterGroups(bytes: Uint8Array): Uint8Array {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(bytes).toString('utf8'))
  } catch {
    return bytes
  }
  if (!isPlainObject(parsed)) return bytes
  const groups = Array.isArray(parsed['Groups']) ? parsed['Groups'] : []
  const existing = new Set<string>()
  for (const group of groups) {
    if (!isPlainObject(group)) continue
    const ids = group['Ids']
    if (!Array.isArray(ids)) continue
    for (const id of ids) if (typeof id === 'string') existing.add(id)
  }
  const missing = LIVE2D_STANDARD_PARAMETERS.filter((id) => !existing.has(id))
  if (missing.length === 0) return bytes
  const next = {
    ...parsed,
    Groups: [...groups, { Target: 'Parameter', Name: 'StandardControls', Ids: missing }]
  }
  return new Uint8Array(Buffer.from(JSON.stringify(next), 'utf8'))
}

/** 读取 golden 目录时逐个核对链接目标；不跟随任何符号链接，避免把仓库外文件打包。 */
async function copyGoldenFamily(root: string, exportDir: string, signal: AbortSignal): Promise<BinderFile[]> {
  const files: BinderFile[] = []
  const walk = async (dir: string): Promise<void> => {
    if (signal.aborted) throw new AppError('LIVE2D_BINDER_CANCELLED', { step: 'collect' })
    const children = await readdir(dir, { withFileTypes: true })
    children.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
    for (const child of children) {
      const full = join(dir, child.name)
      const info = await lstat(full)
      if (info.isSymbolicLink()) {
        throw new AppError('LIVE2D_BINDER_FAILED', {
          step: 'collect',
          reason: `golden model contains a symbolic link: ${relative(root, full)}`
        })
      }
      if (info.isDirectory()) {
        await walk(full)
        continue
      }
      if (!info.isFile()) {
        throw new AppError('LIVE2D_BINDER_FAILED', {
          step: 'collect',
          reason: `golden model contains an unsupported entry: ${relative(root, full)}`
        })
      }
      const real = await realpath(full)
      if (!contained(root, real)) {
        throw new AppError('LIVE2D_BINDER_FAILED', {
          step: 'collect',
          reason: `golden model path escapes its root: ${relative(root, full)}`
        })
      }
      const raw = new Uint8Array(await readFile(real))
      const bytes = full.toLowerCase().endsWith('.model3.json') ? ensureStandardParameterGroups(raw) : raw
      const relativePath = relative(root, full).split(sep).join('/')
      const target = join(exportDir, ...relativePath.split('/'))
      await mkdir(dirname(target), { recursive: true, mode: 0o700 })
      await writeFile(target, bytes, { mode: 0o600 })
      files.push({ relativePath, bytes, sha256: sha256(bytes) })
    }
  }
  await walk(root)
  files.sort((left, right) =>
    left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0
  )
  return files
}

function evidenceFor(input: {
  runDir: string
  exportDir: string
  files: BinderFile[]
  partialFiles: BinderFileDescriptor[]
  startedAt: number
  finishedAt: number | null
  phases: BinderEvidence['phases']
}): BinderEvidence {
  return {
    runDir: input.runDir,
    psdPath: join(input.runDir, 'input.psd'),
    exportDir: input.exportDir,
    target: FAKE_BINDER_TARGET,
    serverName: 'fake-binder',
    binderVersion: FAKE_BINDER_VERSION,
    importJobId: null,
    exportJobId: null,
    projectId: null,
    phases: input.phases,
    files: input.files.map(descriptorOf),
    partialFiles: input.partialFiles,
    binderState: null,
    processExited: false,
    startedAt: input.startedAt,
    finishedAt: input.finishedAt
  }
}

/**
 * 确定性 Binder：把配置的黄金模型家族复制到本次构建的隔离目录，
 * 产物与真实导出一样经过静态校验与归档；不会启动任何外部进程。
 */
export function createFakeBinder(options: { goldenDir: string; now?: () => number }): BinderAdapter {
  const now = options.now ?? (() => Date.now())
  return {
    async build(request: BinderBuildRequest): Promise<BinderResult> {
      const startedAt = now()
      const runDir = request.workDir
      const exportDir = join(runDir, 'export')
      const psdPath = join(runDir, 'input.psd')
      const phases: BinderEvidence['phases'] = []
      const phase = <T>(
        step: BinderEvidence['phases'][number]['step'],
        action: () => Promise<T>
      ): Promise<T> => {
        const phaseStart = now()
        return action().then(
          (value) => {
            phases.push({ step, status: 'ok', durationMs: Math.max(0, now() - phaseStart) })
            return value
          },
          (error: unknown) => {
            phases.push({
              step,
              status: 'failed',
              durationMs: Math.max(0, now() - phaseStart),
              code: error instanceof AppError ? error.code : 'SYS_INTERNAL',
              reason: error instanceof Error ? error.message.slice(0, 120) : 'fake binder failed'
            })
            throw error
          }
        )
      }

      let files: BinderFile[] = []
      try {
        if (request.signal.aborted) {
          throw new AppError('LIVE2D_BINDER_CANCELLED', { step: 'worker' })
        }
        if (!(request.psdBytes instanceof Uint8Array) || request.psdBytes.byteLength === 0) {
          throw new AppError('LIVE2D_BINDER_FAILED', { step: 'worker', reason: 'empty_psd' })
        }
        const root = await phase('worker', async () => {
          const goldenRoot = await assertGoldenModelDir(options.goldenDir)
          await mkdir(runDir, { recursive: true, mode: 0o700 })
          await writeFile(psdPath, request.psdBytes, { mode: 0o600 })
          return goldenRoot
        })
        files = await phase('collect', () => {
          return mkdir(exportDir, { recursive: true, mode: 0o700 }).then(() =>
            copyGoldenFamily(root, exportDir, request.signal)
          )
        })
        const finishedAt = now()
        const evidence = evidenceFor({
          runDir,
          exportDir,
          files,
          partialFiles: [],
          startedAt,
          finishedAt,
          phases
        })
        return {
          files,
          binderVersion: FAKE_BINDER_VERSION,
          providerVersion: 'fake-golden',
          evidence,
          durationMs: Math.max(0, finishedAt - startedAt)
        }
      } catch (error) {
        const finishedAt = now()
        const code = error instanceof AppError ? error.code : 'LIVE2D_BINDER_FAILED'
        const binderCode =
          code === 'LIVE2D_BINDER_CANCELLED' || code === 'LIVE2D_BINDER_TIMEOUT'
            ? code
            : 'LIVE2D_BINDER_FAILED'
        const details =
          error instanceof AppError && Object.keys(error.details).length > 0
            ? error.details
            : { step: 'collect', reason: error instanceof Error ? error.message.slice(0, 120) : 'unknown' }
        throw new BinderBuildError(
          binderCode,
          details,
          evidenceFor({
            runDir,
            exportDir,
            files,
            partialFiles: files.map(descriptorOf),
            startedAt,
            finishedAt,
            phases
          })
        )
      }
    }
  }
}

/** 仅当显式启用且黄金模型目录可用时返回配置；生产和普通测试保持 PSD2Live 默认。 */
export function resolveFakeBinderConfig(env: FakeBinderEnvironment): FakeBinderConfig | null {
  if (env['AGENT2LIVE_FAKE_BINDER'] !== '1') return null
  const goldenDir = env['AGENT2LIVE_GOLDEN_MODEL_DIR']?.trim() ?? ''
  if (goldenDir.length === 0) {
    throw new Error('AGENT2LIVE_FAKE_BINDER=1 requires AGENT2LIVE_GOLDEN_MODEL_DIR')
  }
  return { goldenDir }
}
