import { describe, expect, it, vi } from 'vitest'
import { createSafeMcpFetch } from '../safe-fetch'

describe('safe MCP fetch', () => {
  it('rejects remote plaintext HTTP before calling fetch', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
    const safeFetch = createSafeMcpFetch({
      fetch: fetchImpl,
      lookup: async () => [{ address: '93.184.216.34', family: 4 }]
    })

    await expect(safeFetch('http://example.com/mcp')).rejects.toThrow('MCP_URL_INSECURE')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('rejects hostnames that resolve to private addresses', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
    const safeFetch = createSafeMcpFetch({
      fetch: fetchImpl,
      lookup: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '10.0.0.8', family: 4 }
      ]
    })

    await expect(safeFetch('https://example.com/mcp')).rejects.toThrow('MCP_URL_PRIVATE')
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('revalidates every redirect target', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      return new Response(null, {
        status: 302,
        headers: { location: 'https://private.example/mcp' }
      })
    })
    const lookup = vi.fn(async (hostname: string) =>
      hostname === 'private.example'
        ? [{ address: '127.0.0.1', family: 4 as const }]
        : [{ address: '93.184.216.34', family: 4 as const }]
    )
    const safeFetch = createSafeMcpFetch({ fetch: fetchImpl, lookup })

    await expect(safeFetch('https://public.example/mcp')).rejects.toThrow('MCP_URL_PRIVATE')
    expect(lookup).toHaveBeenCalledTimes(2)
  })

  it('allows loopback HTTP for a local MCP server', async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('ok', { status: 200 }))
    const safeFetch = createSafeMcpFetch({
      fetch: fetchImpl,
      lookup: async () => [{ address: '127.0.0.1', family: 4 }]
    })

    const response = await safeFetch('http://127.0.0.1:4312/mcp')
    expect(response.status).toBe(200)
    expect(fetchImpl).toHaveBeenCalledOnce()
  })
})
