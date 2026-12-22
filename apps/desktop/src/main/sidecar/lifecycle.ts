import { app, utilityProcess, type UtilityProcess } from 'electron'
import { randomUUID } from 'node:crypto'
import type { FileGrantTarget } from '@agent2live/contracts'
import { existsSync, readFileSync, rmSync, watch, type FSWatcher } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseLocalServiceEndpoint, type LocalServiceInfo } from '@agent2live/contracts'
import { resolveBundledSkillsDir } from './bundled-skills'
import { resolveEnvValue } from './env-file'
import { getSecretVault } from '../secrets/secret-vault'

const ENTRY_WATCH_DEBOUNCE_MS = 200
const SIDECAR_EXIT_TIMEOUT_MS = 2_000

type SidecarReadyListener = (info: LocalServiceInfo) => void

let child: UtilityProcess | null = null
let info: LocalServiceInfo | null = null
let lastError: Error | null = null
const readyListeners = new Set<SidecarReadyListener>()
let hookSourceListeners: Array<() => void> = []
let entryWatcher: FSWatcher | null = null
let restartTimer: NodeJS.Timeout | null = null
let restartInFlight = false
let restartQueued = false

function serverEntryCandidates(): string[] {
  if (process.env.AGENT2LIVE_SERVER_ENTRY) return [process.env.AGENT2LIVE_SERVER_ENTRY]
  if (app.isPackaged) return [join(process.resourcesPath, 'server', 'index.cjs')]
  // unpackaged: `out/main/index.js` -> apps/desktop (via app path) or out/main (via __dirname)
  return [
    join(app.getAppPath(), '..', 'server', 'dist', 'index.cjs'),
    join(app.getAppPath(), '..', '..', '..', 'server', 'dist', 'index.cjs'),
    join(__dirname, '..', '..', '..', 'server', 'dist', 'index.cjs')
  ]
}

function serverEntry(): string {
  const candidates = serverEntryCandidates()
  const found = candidates.find((candidate) => existsSync(candidate))
  return found ?? candidates[0]!
}

export function resolveDataDir(): string {
  return process.env.AGENT2LIVE_DATA_DIR ?? app.getPath('userData')
}

export function onSidecarReady(listener: SidecarReadyListener): () => void {
  readyListeners.add(listener)
  return () => {
    readyListeners.delete(listener)
  }
}

export function onSidecarHookSourceChanged(listener: () => void): () => void {
  hookSourceListeners.push(listener)
  return () => {
    hookSourceListeners = hookSourceListeners.filter((candidate) => candidate !== listener)
  }
}

function notifySidecarReady(value: LocalServiceInfo): void {
  for (const listener of readyListeners) {
    try {
      listener(value)
    } catch {
      // 主进程监听器失败不能影响 sidecar 启动结果。
    }
  }
}

function notifyHookSourceChanged(): void {
  for (const listener of hookSourceListeners) {
    try {
      listener()
    } catch {
      // 状态刷新失败时由下一次校准恢复。
    }
  }
}

/** 开发目录与打包资源中定位独立 reporter 入口；缺失时由安装器报告 REPORTER_MISSING。 */
export function resolveHookReporterEntry(): string | null {
  const candidates = app.isPackaged
    ? [join(process.resourcesPath, 'server', 'hook-reporter.cjs')]
    : [
        join(app.getAppPath(), '..', 'server', 'dist', 'hook-reporter.cjs'),
        join(app.getAppPath(), '..', '..', '..', 'server', 'dist', 'hook-reporter.cjs'),
        join(__dirname, '..', '..', '..', 'server', 'dist', 'hook-reporter.cjs')
      ]
  return candidates.find((candidate) => existsSync(candidate)) ?? null
}

function repoEnvCandidates(): string[] {
  // Dev only: the repo root .env. app path is apps/desktop (or the repo root itself).
  return [join(app.getAppPath(), '..', '.env'), join(app.getAppPath(), '..', '..', '.env')]
}

function handleSidecarMessage(proc: UtilityProcess, message: unknown): void {
  respondToSecretRequest(proc, message)
  const typed = message as { type?: unknown }
  if (typed.type === 'hook.source.changed') notifyHookSourceChanged()
}

function respondToSecretRequest(proc: UtilityProcess, message: unknown): void {
  const request = message as { type?: string; id?: string; secretRef?: string }
  if (request.type !== 'secret.request' || !request.id || !request.secretRef) return
  let value: string | null = null
  try {
    value = getSecretVault().resolve(request.secretRef)
  } catch {
    value = null
  }
  try {
    proc.postMessage({ type: 'secret.response', id: request.id, value })
  } catch {
    // The sidecar exited with the request in flight; its pending resolve already fails closed.
  }
}

/** 限定为本次系统选择器的结果和目标，返回工作台时只确认授权状态。 */
export async function grantSelectedDirectory(directory: string, target: FileGrantTarget): Promise<boolean> {
  const proc = child
  if (!proc || !info) return false
  const id = randomUUID()
  return new Promise<boolean>((resolve) => {
    const finish = (ok: boolean) => {
      clearTimeout(timer)
      proc.removeListener('message', receive)
      resolve(ok)
    }
    const receive = (message: unknown) => {
      const reply = message as { type?: string; id?: string; ok?: boolean }
      if (reply?.type === 'files.granted' && reply.id === id) finish(reply.ok === true)
    }
    const timer = setTimeout(() => finish(false), 5500)
    proc.on('message', receive)
    try {
      proc.postMessage({ type: 'files.grant', id, target, directory, deadline: Date.now() + 5000 })
    } catch {
      finish(false)
    }
  })
}

function devPsd2LiveCandidates(): string[] {
  const appPath = app.getAppPath()
  return [
    join(appPath, '..', '..', '..', 'psd2live'),
    join(appPath, '..', '..', 'psd2live'),
    join(appPath, '..', 'psd2live')
  ].map((candidate) => resolve(candidate))
}

function resolveBundledPsd2LiveDir(): string | null {
  if (process.env.AGENT2LIVE_E2E === '1') return null
  if (app.isPackaged) {
    const bundled = join(process.resourcesPath, 'psd2live')
    return existsSync(join(bundled, 'psd2live-cli.json')) ? bundled : null
  }
  for (const candidate of devPsd2LiveCandidates()) {
    if (!existsSync(candidate)) continue
    if (existsSync(join(candidate, 'psd2live-cli.json'))) return candidate
    if (
      existsSync(join(candidate, 'build.gradle.kts')) ||
      existsSync(join(candidate, 'build', 'run', 'jvm.args'))
    ) {
      return candidate
    }
  }
  return null
}

function applyPsd2LiveEnv(env: Record<string, string>): void {
  if (app.isPackaged) {
    delete env.PSD2LIVE_DIR
    delete env.PSD2LIVE_MCP_COMMAND
    delete env.PSD2LIVE_MCP_ARGS
  } else {
    if (env.PSD2LIVE_DIR?.trim()) return
    const envFile = repoEnvCandidates().find((path) => existsSync(path))
    const configured = envFile && resolveEnvValue([envFile], 'PSD2LIVE_DIR')?.trim()
    if (envFile && configured) {
      env.PSD2LIVE_DIR = resolve(dirname(envFile), configured)
      return
    }
  }
  const psd2liveDir = resolveBundledPsd2LiveDir()
  if (psd2liveDir !== null) env.PSD2LIVE_DIR = psd2liveDir
}

export async function startSidecar(): Promise<LocalServiceInfo> {
  if (info) return info
  const entry = serverEntry()
  if (!existsSync(entry)) throw new Error(`server bundle not found: ${entry}`)
  const dir = resolveDataDir()
  const endpointFile = join(dir, 'runtime', 'endpoint.json')
  rmSync(endpointFile, { force: true })

  const env: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value
  }
  env.AGENT2LIVE_DATA_DIR = dir
  // Dev convenience: fill selected vars from the repo .env unless the shell already set them.
  if (!app.isPackaged) {
    for (const key of ['AGENT2LIVE_PORT', 'AGENT2LIVE_TOKEN']) {
      if (process.env[key] !== undefined) continue
      const value = resolveEnvValue(repoEnvCandidates(), key)
      if (value) env[key] = value
    }
  }
  if (app.isPackaged) {
    env.AGENT2LIVE_MIGRATIONS_DIR = join(process.resourcesPath, 'server', 'migrations')
    // Sidecar 无法读取 Electron 的打包状态；显式标记让仅开发使用的能力在打包后关闭。
    env.AGENT2LIVE_PACKAGED = '1'
  }
  // PSD2Live 随应用分发（打包资源），开发模式优先读取环境变量与项目配置，再解析同级本地 checkout。
  applyPsd2LiveEnv(env)
  const bundledSkillsDir = resolveBundledSkillsDir({
    packaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
    dirname: __dirname
  })
  if (bundledSkillsDir !== null) env.AGENT2LIVE_BUNDLED_SKILLS_DIR = bundledSkillsDir

  const proc = utilityProcess.fork(entry, [], { env, stdio: 'pipe' })
  child = proc
  proc.stdout?.on('data', (chunk: Buffer) => console.log(`[sidecar] ${chunk.toString().trimEnd()}`))
  proc.stderr?.on('data', (chunk: Buffer) => console.error(`[sidecar] ${chunk.toString().trimEnd()}`))
  proc.on('message', (message: unknown) => handleSidecarMessage(proc, message))
  proc.on('exit', (code) => {
    // stopSidecar clears the reference before killing, so this exit is intentional.
    if (child !== proc) return
    lastError = new Error(`sidecar exited with code ${code}`)
    info = null
    child = null
  })

  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    if (existsSync(endpointFile)) {
      const raw = readFileSync(endpointFile, 'utf8')
      try {
        const parsed = parseLocalServiceEndpoint(JSON.parse(raw))
        info = parsed
        notifySidecarReady(parsed)
        return parsed
      } catch (error) {
        // JSON.parse may run before the atomic rename completes; only fail fast on
        // well-formed JSON that still does not describe this app's endpoint.
        if (!(error instanceof SyntaxError)) throw error
      }
    }
    if (lastError) throw lastError
    await delay(100)
  }
  throw new Error('sidecar did not publish endpoint.json within 20s')
}

export function getSidecarInfo(): LocalServiceInfo | null {
  return info
}

export function stopSidecar(): void {
  if (!child) return
  try {
    child.kill()
  } finally {
    child = null
    info = null
  }
}

export function watchSidecarForDev(): void {
  if (app.isPackaged || process.env.AGENT2LIVE_DEV_SIDECAR_WATCH !== '1' || entryWatcher) return
  const entry = serverEntry()
  const directory = dirname(entry)
  const filename = basename(entry)
  try {
    entryWatcher = watch(directory, (_event, changed) => {
      // Platforms may report a null filename; treat that as a change to the entry.
      if (changed !== null && changed !== filename) return
      scheduleSidecarRestart()
    })
  } catch (error) {
    console.error('[sidecar] failed to watch server bundle', error)
    return
  }
  entryWatcher.on('error', (error) => {
    console.error('[sidecar] server bundle watcher failed', error)
  })
  console.log(`[sidecar] watching ${entry} for changes`)
}

function scheduleSidecarRestart(): void {
  if (restartTimer) clearTimeout(restartTimer)
  restartTimer = setTimeout(() => {
    restartTimer = null
    void restartSidecar()
  }, ENTRY_WATCH_DEBOUNCE_MS)
  restartTimer.unref()
}

async function restartSidecar(): Promise<void> {
  if (restartInFlight) {
    restartQueued = true
    return
  }
  restartInFlight = true
  try {
    do {
      restartQueued = false
      await restartSidecarOnce()
    } while (restartQueued)
  } finally {
    restartInFlight = false
  }
}

async function restartSidecarOnce(): Promise<void> {
  // Watch events also fire while tsup cleans dist; wait for the rebuilt bundle.
  if (!existsSync(serverEntry())) return
  console.log('[sidecar] server bundle changed, restarting')
  await stopSidecarAndWait()
  lastError = null
  try {
    await startSidecar()
    console.log('[sidecar] restarted')
  } catch (error) {
    console.error('[sidecar] restart failed', error)
  }
}

function stopSidecarAndWait(): Promise<void> {
  const proc = child
  if (!proc) return Promise.resolve()
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, SIDECAR_EXIT_TIMEOUT_MS)
    timer.unref()
    proc.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
    stopSidecar()
  })
}
