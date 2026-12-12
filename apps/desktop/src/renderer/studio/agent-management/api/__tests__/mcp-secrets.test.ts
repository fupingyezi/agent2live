import { describe, expect, it, vi } from 'vitest'
import { protectMcpSecrets } from '../mcp-secrets'

describe('protectMcpSecrets', () => {
  it('replaces environment values and headers with vault references', async () => {
    const store = vi.fn(async ({ label }: { label: string; value: string }) => ({
      secretRef: label.includes('TOKEN') ? 'sec_token' : 'sec_auth'
    }))
    const protectedInput = await protectMcpSecrets(
      {
        servers: {
          filesystem: {
            command: 'node',
            args: ['server.js'],
            env: { TOKEN: 'raw-token' }
          },
          remote: {
            url: 'https://example.com/mcp',
            headers: { Authorization: 'Bearer raw-token' }
          }
        }
      },
      store
    )

    expect(protectedInput).toEqual({
      servers: {
        filesystem: {
          command: 'node',
          args: ['server.js'],
          env: { TOKEN: 'secret:sec_token' }
        },
        remote: {
          url: 'https://example.com/mcp',
          headers: { Authorization: 'secret:sec_auth' }
        }
      }
    })
    expect(store).toHaveBeenCalledTimes(2)
  })

  it('leaves existing secret references unchanged', async () => {
    const store = vi.fn()
    const input = {
      command: 'node',
      env: { TOKEN: 'secret:sec_existing' }
    }
    expect(await protectMcpSecrets(input, store)).toEqual(input)
    expect(store).not.toHaveBeenCalled()
  })

  it('protects server arrays', async () => {
    const store = vi.fn(async () => ({ secretRef: 'sec_array' }))
    expect(await protectMcpSecrets([{ command: 'node', env: { TOKEN: 'raw' } }], store)).toEqual([
      { command: 'node', env: { TOKEN: 'secret:sec_array' } }
    ])
  })
})
