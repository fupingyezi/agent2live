// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  SEE_THROUGH_SETTINGS_STORAGE_KEY,
  loadSeeThroughServiceSettings,
  saveSeeThroughServiceSettings,
  storeSeeThroughToken,
  type StoredSeeThroughServices
} from '../service-settings'

const TOKEN_REF = `sec_${'0'.repeat(26)}`

function memoryStorage(initial: Record<string, string> = {}): Pick<Storage, 'getItem' | 'setItem'> {
  const values = new Map(Object.entries(initial))
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value)
    }
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('see-through service settings', () => {
  it('loads independent settings for both services', () => {
    const storage = memoryStorage({
      [SEE_THROUGH_SETTINGS_STORAGE_KEY]: JSON.stringify({
        schemaVersion: 'see-through-services/1',
        private_worker: { baseUrl: 'http://127.0.0.1:8080' },
        hf_space: {
          baseUrl: 'https://huggingface.co/spaces/acme/see-through',
          tokenRef: TOKEN_REF
        }
      })
    })

    expect(loadSeeThroughServiceSettings(storage)).toEqual({
      schemaVersion: 'see-through-services/1',
      private_worker: { baseUrl: 'http://127.0.0.1:8080' },
      hf_space: {
        baseUrl: 'https://huggingface.co/spaces/acme/see-through',
        tokenRef: TOKEN_REF
      }
    })
  })

  it('ignores corrupt stored data', () => {
    expect(
      loadSeeThroughServiceSettings(memoryStorage({ [SEE_THROUGH_SETTINGS_STORAGE_KEY]: '{not-json' }))
    ).toEqual({
      schemaVersion: 'see-through-services/1',
      private_worker: {},
      hf_space: {}
    })
    expect(
      loadSeeThroughServiceSettings(
        memoryStorage({
          [SEE_THROUGH_SETTINGS_STORAGE_KEY]: JSON.stringify({
            schemaVersion: 'see-through-services/1',
            private_worker: { token: 'plaintext' }
          })
        })
      )
    ).toEqual({
      schemaVersion: 'see-through-services/1',
      private_worker: {},
      hf_space: {}
    })
  })

  it('stores each token under a stable mode-specific label', async () => {
    const store = vi.fn(async ({ label }: { label: string; value: string }) => ({
      secretRef: label.endsWith('hf_space') ? `sec_${'1'.repeat(26)}` : `sec_${'2'.repeat(26)}`
    }))
    vi.stubGlobal('agent2live', { secrets: { store } })

    await expect(storeSeeThroughToken('private_worker', 'worker-secret')).resolves.toEqual({
      secretRef: `sec_${'2'.repeat(26)}`
    })
    await expect(storeSeeThroughToken('hf_space', 'hf-secret')).resolves.toEqual({
      secretRef: `sec_${'1'.repeat(26)}`
    })
    expect(store).toHaveBeenNthCalledWith(1, {
      label: 'see-through-token:private_worker',
      value: 'worker-secret'
    })
    expect(store).toHaveBeenNthCalledWith(2, {
      label: 'see-through-token:hf_space',
      value: 'hf-secret'
    })
  })

  it('round-trips both service configurations without storing token values', () => {
    const storage = memoryStorage()
    const settings: StoredSeeThroughServices = {
      schemaVersion: 'see-through-services/1',
      private_worker: { baseUrl: 'http://127.0.0.1:8080' },
      hf_space: { tokenRef: TOKEN_REF }
    }

    saveSeeThroughServiceSettings(settings, storage)

    expect(loadSeeThroughServiceSettings(storage)).toEqual(settings)
    expect(storage.getItem(SEE_THROUGH_SETTINGS_STORAGE_KEY)).not.toContain('plaintext')
  })
})
