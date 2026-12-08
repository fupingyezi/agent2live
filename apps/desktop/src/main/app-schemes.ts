import type { CustomScheme } from 'electron'

const APP_SCHEMES: CustomScheme[] = [
  {
    scheme: 'agent2live-model',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true }
  },
  {
    scheme: 'agent2live-core',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true }
  }
]

type RegisterSchemes = (schemes: CustomScheme[]) => void

/**
 * Electron only accepts privileged-scheme registration once, before app readiness.
 * Every app protocol must therefore be present in this single call.
 */
export function registerAppSchemes(register: RegisterSchemes): void {
  register(APP_SCHEMES)
}
