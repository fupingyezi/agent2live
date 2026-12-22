import { _electron as electron, type ElectronApplication, type Page } from '@playwright/test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { studioPage } from '../support/windows'

export interface EndpointInfo {
  schemaVersion: 'endpoint/1'
  baseUrl: string
  token: string
  pid: number
  startedAt: string
}

export interface StudioHandle {
  app: ElectronApplication
  page: Page
  dataDir: string
  endpoint: EndpointInfo
  close(): Promise<void>
}

function readEndpoint(dataDir: string): EndpointInfo | null {
  const path = join(dataDir, 'runtime', 'endpoint.json')
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as Partial<EndpointInfo>
    if (
      value.schemaVersion !== 'endpoint/1' ||
      typeof value.baseUrl !== 'string' ||
      typeof value.token !== 'string' ||
      typeof value.pid !== 'number' ||
      typeof value.startedAt !== 'string'
    )
      return null
    return value as EndpointInfo
  } catch {
    return null
  }
}

export async function waitForEndpoint(dataDir: string, timeoutMs = 20_000): Promise<EndpointInfo> {
  const deadline = Date.now() + timeoutMs
  let lastError = 'endpoint.json was not published'
  while (Date.now() < deadline) {
    const endpoint = readEndpoint(dataDir)
    if (endpoint) {
      try {
        const response = await fetch(new URL('/health', endpoint.baseUrl), {
          headers: { authorization: `Bearer ${endpoint.token}` },
          signal: AbortSignal.timeout(2_000)
        })
        if (response.ok) return endpoint
        lastError = `/health returned ${response.status}`
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
      }
    }
    await delay(100)
  }
  throw new Error(`sidecar endpoint was not ready within ${timeoutMs}ms: ${lastError}`)
}

export interface HookE2eConfig {
  homeDir: string
  claudeConfigDir: string
  codexHome: string
  env: Record<string, string>
}

/** 为 Hook 链路测试准备隔离的 HOME 与 CLI 配置目录，避免接触开发者真实配置。 */
export function createHookE2eConfig(root: string): HookE2eConfig {
  const homeDir = join(root, 'home')
  const claudeConfigDir = join(root, 'claude')
  const codexHome = join(root, 'codex')
  mkdirSync(homeDir, { recursive: true })
  return {
    homeDir,
    claudeConfigDir,
    codexHome,
    env: {
      HOME: homeDir,
      CLAUDE_CONFIG_DIR: claudeConfigDir,
      CODEX_HOME: codexHome
    }
  }
}

export interface LaunchStudioOptions {
  dataDir?: string
  keepData?: boolean
  openPet?: boolean
  env?: Record<string, string>
}

export async function launchStudio(
  prefix = 'agent2live-e2e-',
  options: LaunchStudioOptions = {}
): Promise<StudioHandle> {
  const dataDir = options.dataDir ?? mkdtempSync(join(tmpdir(), prefix))
  const keepData = options.keepData === true
  let app: ElectronApplication | null = null
  try {
    app = await electron.launch({
      args: ['apps/desktop/out/main/index.js'],
      env: {
        ...process.env,
        AGENT2LIVE_DATA_DIR: dataDir,
        AGENT2LIVE_E2E: '1',
        ...(options.openPet === true ? { AGENT2LIVE_OPEN_PET: '1' } : {}),
        ...(options.env ?? {})
      }
    })
    const page = await studioPage(app)
    await page.waitForLoadState('domcontentloaded')
    await page.locator('[data-testid="studio-ready"]').waitFor({ state: 'visible', timeout: 30_000 })
    const endpoint = await waitForEndpoint(dataDir)
    let closed = false
    return {
      app,
      page,
      dataDir,
      endpoint,
      close: async () => {
        if (closed) return
        closed = true
        await app!.close()
        if (!keepData && process.env.AGENT2LIVE_E2E_KEEP_DATA !== '1') {
          rmSync(dataDir, { recursive: true, force: true })
        }
      }
    }
  } catch (error) {
    if (app) await app.close().catch(() => undefined)
    if (!keepData && process.env.AGENT2LIVE_E2E_KEEP_DATA !== '1') {
      rmSync(dataDir, { recursive: true, force: true })
    }
    throw error
  }
}
