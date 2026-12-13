import type { LocalServiceInfo } from '@agent2live/contracts'

const ACTIVE_RUNTIME_TIMEOUT_MS = 3_000

interface ActiveRuntimeResponse {
  ok: boolean
  json(): Promise<unknown>
}

type FetchActiveRuntime = (
  url: URL,
  init: { headers: Record<string, string>; signal: AbortSignal }
) => Promise<ActiveRuntimeResponse>

export interface PetRestoreDeps {
  info: Pick<LocalServiceInfo, 'baseUrl' | 'token'> | null
  open(): void
  fetchActiveRuntime?: FetchActiveRuntime
}

export interface PetStartupDeps extends PetRestoreDeps {
  force: boolean
}

function defaultFetch(): FetchActiveRuntime {
  return (url, init) => fetch(url, init)
}

/**
 * 启动时若有已启用的桌宠，恢复它的窗口。
 * 服务未就绪、没有活动桌宠或请求失败时静默跳过，不阻塞 Studio 启动。
 */
export async function restorePetWindow(deps: PetRestoreDeps): Promise<boolean> {
  if (deps.info === null) return false
  const request = deps.fetchActiveRuntime ?? defaultFetch()
  try {
    const response = await request(new URL('/api/v1/pets/active/runtime', deps.info.baseUrl), {
      headers: { authorization: `Bearer ${deps.info.token}` },
      signal: AbortSignal.timeout(ACTIVE_RUNTIME_TIMEOUT_MS)
    })
    if (!response.ok) return false
    const payload: unknown = await response.json()
    if (typeof payload !== 'object' || payload === null) return false
    if (typeof (payload as { petId?: unknown }).petId !== 'string') return false
    deps.open()
    return true
  } catch {
    return false
  }
}

/**
 * 启动桌宠窗口：强制开窗用于自动化，常规启动只恢复服务端已启用的桌宠。
 */
export async function startPetWindow(deps: PetStartupDeps): Promise<boolean> {
  if (deps.force) {
    deps.open()
    return true
  }
  return restorePetWindow(deps)
}
