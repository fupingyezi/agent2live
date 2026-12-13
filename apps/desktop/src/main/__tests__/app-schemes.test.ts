import { describe, expect, it, vi } from 'vitest'
import type { CustomScheme } from 'electron'
import { registerAppSchemes } from '../app-schemes'

describe('privileged app schemes', () => {
  it('registers model and core protocols in one Electron call', () => {
    const register = vi.fn<(schemes: CustomScheme[]) => void>()

    registerAppSchemes(register)

    expect(register).toHaveBeenCalledTimes(1)
    expect(register.mock.calls[0]?.[0].map(({ scheme }) => scheme)).toEqual([
      'agent2live-model',
      'agent2live-core'
    ])
    expect(register.mock.calls[0]?.[0].every(({ privileges }) => privileges?.secure === true)).toBe(true)
    expect(register.mock.calls[0]?.[0].every(({ privileges }) => privileges?.supportFetchAPI === true)).toBe(
      true
    )
  })
})
