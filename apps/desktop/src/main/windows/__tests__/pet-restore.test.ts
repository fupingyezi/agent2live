import { describe, expect, it, vi } from 'vitest'
import { restorePetWindow, startPetWindow, type PetStartupDeps } from '../pet-restore'

const endpoint = { baseUrl: 'http://127.0.0.1:3000', token: 't'.repeat(32) }
const activeUrl = new URL('/api/v1/pets/active/runtime', endpoint.baseUrl)

function deps(overrides: Partial<PetStartupDeps> = {}) {
  const open = vi.fn()
  const fetchActiveRuntime = vi.fn(async () => ({
    ok: true,
    json: async () => ({ petId: 'pet_1' })
  }))
  return { info: endpoint, force: false, open, fetchActiveRuntime, ...overrides }
}

describe('restorePetWindow', () => {
  it('opens the pet window when an active runtime is available', async () => {
    const setup = deps()

    await expect(restorePetWindow(setup)).resolves.toBe(true)
    expect(setup.fetchActiveRuntime).toHaveBeenCalledWith(
      activeUrl,
      expect.objectContaining({ headers: { authorization: `Bearer ${endpoint.token}` } })
    )
    expect(setup.open).toHaveBeenCalledOnce()
  })

  it('does not query or open when the sidecar has no endpoint', async () => {
    const setup = deps({ info: null })

    await expect(restorePetWindow(setup)).resolves.toBe(false)
    expect(setup.fetchActiveRuntime).not.toHaveBeenCalled()
    expect(setup.open).not.toHaveBeenCalled()
  })

  it('does not open when no pet is enabled', async () => {
    const setup = deps({
      fetchActiveRuntime: vi.fn(async () => ({ ok: false, json: async () => ({}) }))
    })

    await expect(restorePetWindow(setup)).resolves.toBe(false)
    expect(setup.open).not.toHaveBeenCalled()
  })

  it('ignores malformed payloads and request failures', async () => {
    const malformed = deps({
      fetchActiveRuntime: vi.fn(async () => ({ ok: true, json: async () => ({}) }))
    })
    const failing = deps({
      fetchActiveRuntime: vi.fn(async () => {
        throw new Error('offline')
      })
    })

    await expect(restorePetWindow(malformed)).resolves.toBe(false)
    await expect(restorePetWindow(failing)).resolves.toBe(false)
    expect(malformed.open).not.toHaveBeenCalled()
    expect(failing.open).not.toHaveBeenCalled()
  })
})

describe('startPetWindow', () => {
  it('force-opens without querying the sidecar', async () => {
    const setup = deps({ force: true, info: null })

    await expect(startPetWindow(setup)).resolves.toBe(true)
    expect(setup.fetchActiveRuntime).not.toHaveBeenCalled()
    expect(setup.open).toHaveBeenCalledOnce()
  })

  it('restores the enabled pet when not forced', async () => {
    const setup = deps()

    await expect(startPetWindow(setup)).resolves.toBe(true)
    expect(setup.fetchActiveRuntime).toHaveBeenCalledWith(
      activeUrl,
      expect.objectContaining({ headers: { authorization: `Bearer ${endpoint.token}` } })
    )
    expect(setup.open).toHaveBeenCalledOnce()
  })

  it('does not open when not forced and no pet is enabled', async () => {
    const setup = deps({
      fetchActiveRuntime: vi.fn(async () => ({ ok: false, json: async () => ({}) }))
    })

    await expect(startPetWindow(setup)).resolves.toBe(false)
    expect(setup.open).not.toHaveBeenCalled()
  })
})
