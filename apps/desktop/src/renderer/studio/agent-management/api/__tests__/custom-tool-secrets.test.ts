import { describe, expect, it, vi } from 'vitest'
import { protectCustomToolSecrets } from '../custom-tool-secrets'

describe('protectCustomToolSecrets', () => {
  it('replaces custom HTTP header values with secret references', async () => {
    const store = vi.fn(async () => ({ secretRef: 'sec_tool' }))
    const result = await protectCustomToolSecrets(
      [
        {
          id: 'summary',
          execution: { headers: { Authorization: 'Bearer secret' } }
        }
      ],
      store
    )
    expect(result).toEqual([
      {
        id: 'summary',
        execution: { headers: { Authorization: 'secret:sec_tool' } }
      }
    ])
  })
})
