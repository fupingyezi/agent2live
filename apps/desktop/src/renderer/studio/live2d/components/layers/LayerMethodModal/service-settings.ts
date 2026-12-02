import type { Live2DDecomposeRunProviderMode } from '@agent2live/contracts'

export const SEE_THROUGH_SETTINGS_STORAGE_KEY = 'agent2live:see-through-services:v1'

const SECRET_REF_PATTERN = /^sec_[0-9A-HJKMNP-TV-Z]{26}$/

export interface StoredSeeThroughService {
  baseUrl?: string
  tokenRef?: string
}

export interface StoredSeeThroughServices {
  schemaVersion: 'see-through-services/1'
  private_worker: StoredSeeThroughService
  hf_space: StoredSeeThroughService
}

type SettingsStorage = Pick<Storage, 'getItem' | 'setItem'>

type StoredMode = Live2DDecomposeRunProviderMode

function emptySettings(): StoredSeeThroughServices {
  return {
    schemaVersion: 'see-through-services/1',
    private_worker: {},
    hf_space: {}
  }
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function storedService(value: unknown): StoredSeeThroughService {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  const record = value as Record<string, unknown>
  const baseUrl = stringValue(record.baseUrl)
  const tokenRef = stringValue(record.tokenRef)
  return {
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(tokenRef === undefined || !SECRET_REF_PATTERN.test(tokenRef) ? {} : { tokenRef })
  }
}

export function loadSeeThroughServiceSettings(
  storage: SettingsStorage = window.localStorage
): StoredSeeThroughServices {
  try {
    const raw = storage.getItem(SEE_THROUGH_SETTINGS_STORAGE_KEY)
    if (raw === null) return emptySettings()
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (parsed.schemaVersion !== 'see-through-services/1') return emptySettings()
    return {
      schemaVersion: 'see-through-services/1',
      private_worker: storedService(parsed.private_worker),
      hf_space: storedService(parsed.hf_space)
    }
  } catch {
    return emptySettings()
  }
}

export function saveSeeThroughServiceSettings(
  settings: StoredSeeThroughServices,
  storage: SettingsStorage = window.localStorage
): void {
  storage.setItem(SEE_THROUGH_SETTINGS_STORAGE_KEY, JSON.stringify(settings))
}

export async function storeSeeThroughToken(mode: StoredMode, token: string): Promise<{ secretRef: string }> {
  const bridge = window.agent2live
  if (!bridge) throw new Error('agent2live preload bridge is unavailable')
  return bridge.secrets.store({
    label: `see-through-token:${mode}`,
    value: token.trim()
  })
}
