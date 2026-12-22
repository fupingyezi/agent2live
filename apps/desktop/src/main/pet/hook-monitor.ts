import { existsSync, watch, type FSWatcher } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type {
  ExternalTaskSource,
  ExternalTaskSourceDto,
  LocalServiceInfo,
  PatchExternalTaskSourceInput
} from '@agent2live/contracts'
import { IPC_CHANNELS, type PetHookStatusResult } from '@desktop/shared'
import { getStudioWindow } from '../windows/studio-window'
import {
  getSidecarInfo,
  onSidecarHookSourceChanged,
  onSidecarReady,
  resolveDataDir,
  resolveHookReporterEntry
} from '../sidecar/lifecycle'
import { HookInstaller, type HookSourceSyncClient } from './hook-installer'

const REQUEST_TIMEOUT_MS = 2500
const REFRESH_DEBOUNCE_MS = 250
const WATCH_FILENAMES = new Set(['settings.json', 'hooks.json', 'config.toml'])

class HttpSourceSyncClient implements HookSourceSyncClient {
  private readonly forced = new Set<ExternalTaskSource>(['claude', 'codex'])

  constructor(private readonly info: LocalServiceInfo) {}

  async patchSource(
    source: ExternalTaskSource,
    input: PatchExternalTaskSourceInput
  ): Promise<ExternalTaskSourceDto> {
    const listed = await this.request('/api/v1/external-task-sources')
    if (!listed.ok) throw new Error('SOURCE_LIST_FAILED')
    const payload = (await listed.json()) as { items: ExternalTaskSourceDto[] }
    const current = payload.items.find((item) => item.source === source)
    if (current === undefined) throw new Error('SOURCE_MISSING')
    const unchanged =
      current.enabled === input.enabled &&
      current.installationId === input.installationId &&
      current.configState === input.configState &&
      (input.configState !== 'error' || current.reasonCode === input.reasonCode)
    if (unchanged && !this.forced.has(source)) return current
    const patched = await this.request(`/api/v1/external-task-sources/${source}`, {
      method: 'PATCH',
      body: JSON.stringify(input),
      ifMatch: String(current.rowVersion)
    })
    if (!patched.ok) throw new Error('SOURCE_PATCH_FAILED')
    const dto = (await patched.json()) as ExternalTaskSourceDto
    this.forced.delete(source)
    return dto
  }

  private request(
    path: string,
    options: { method?: string; body?: string; ifMatch?: string } = {}
  ): Promise<Response> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.info.token}`
    }
    if (options.body !== undefined) headers['content-type'] = 'application/json'
    if (options.ifMatch !== undefined) headers['if-match'] = options.ifMatch
    return fetch(`${this.info.baseUrl}${path}`, {
      method: options.method ?? 'GET',
      headers,
      ...(options.body === undefined ? {} : { body: options.body }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
  }
}

function claudeConfigDir(): string {
  const configured = process.env.CLAUDE_CONFIG_DIR
  return configured !== undefined && configured.length > 0 ? configured : join(homedir(), '.claude')
}

function codexHome(): string {
  const configured = process.env.CODEX_HOME
  return configured !== undefined && configured.length > 0 ? configured : join(homedir(), '.codex')
}

let installer: HookInstaller | null = null
let syncState: { pid: number; client: HookSourceSyncClient } | null = null
let initialized = false
let lastBroadcast: string | null = null
let debounceTimer: ReturnType<typeof setTimeout> | null = null
const watchers = new Map<string, FSWatcher>()

function getInstaller(): HookInstaller {
  if (installer === null) {
    installer = new HookInstaller({
      dataDir: resolveDataDir(),
      supported: process.platform === 'darwin',
      executablePath: process.execPath,
      reporterPath: resolveHookReporterEntry(),
      claudeConfigDir: claudeConfigDir(),
      codexHome: codexHome()
    })
  }
  return installer
}

function syncClient(): HookSourceSyncClient | null {
  const info = getSidecarInfo()
  if (info === null) {
    syncState = null
    return null
  }
  if (syncState === null || syncState.pid !== info.pid) {
    syncState = { pid: info.pid, client: new HttpSourceSyncClient(info) }
  }
  return syncState.client
}

function broadcastPetHookStatus(status: PetHookStatusResult): void {
  const studio = getStudioWindow()
  if (studio === null || studio.isDestroyed() || studio.webContents.isDestroyed()) return
  studio.webContents.send(IPC_CHANNELS.petHookChanged, status)
}

function scheduleRefresh(): void {
  if (debounceTimer !== null) clearTimeout(debounceTimer)
  debounceTimer = setTimeout(() => {
    debounceTimer = null
    void refreshPetHookStatus().catch(() => undefined)
  }, REFRESH_DEBOUNCE_MS)
  debounceTimer.unref?.()
}

function ensureWatchers(): void {
  for (const dir of [claudeConfigDir(), codexHome()]) {
    if (watchers.has(dir) || !existsSync(dir)) continue
    try {
      const watcher = watch(dir, (_event, filename) => {
        if (filename !== null && !WATCH_FILENAMES.has(String(filename))) return
        scheduleRefresh()
      })
      watcher.on('error', () => undefined)
      watchers.set(dir, watcher)
    } catch {
      // 目录不可监听时仍由启动、设置打开与 sidecar 消息触发校准。
    }
  }
}

export async function refreshPetHookStatus(): Promise<PetHookStatusResult> {
  ensureWatchers()
  const status = await getInstaller().status(syncClient())
  const serialized = JSON.stringify(status)
  if (serialized !== lastBroadcast) {
    lastBroadcast = serialized
    broadcastPetHookStatus(status)
  }
  return status
}

export async function installPetHook(source: ExternalTaskSource): Promise<PetHookStatusResult> {
  await getInstaller().install(source, syncClient())
  return refreshPetHookStatus()
}

export async function uninstallPetHook(source: ExternalTaskSource): Promise<PetHookStatusResult> {
  await getInstaller().uninstall(source, syncClient())
  return refreshPetHookStatus()
}

export function initPetHookMonitor(): void {
  if (initialized) return
  initialized = true
  onSidecarReady(() => {
    void refreshPetHookStatus().catch(() => undefined)
  })
  onSidecarHookSourceChanged(() => {
    void refreshPetHookStatus().catch(() => undefined)
  })
  ensureWatchers()
  if (getSidecarInfo() !== null) void refreshPetHookStatus().catch(() => undefined)
}
