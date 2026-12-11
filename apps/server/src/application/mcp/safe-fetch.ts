import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'

export interface LookupAddress {
  address: string
  family: 4 | 6
}

export type McpLookup = (hostname: string) => Promise<LookupAddress[]>
export type McpFetch = (input: string | URL, init?: RequestInit) => Promise<Response>

export interface SafeMcpFetchOptions {
  fetch?: McpFetch
  lookup?: McpLookup
  maxRedirects?: number
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1'])

function isPrivateIpv4(address: string): boolean {
  const [a, b] = address.split('.').map(Number)
  if (a === undefined || b === undefined) return true
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  )
}

function isLoopback(address: string): boolean {
  return address === '127.0.0.1' || address === '::1'
}

function isPrivateAddress(address: string): boolean {
  const family = isIP(address)
  if (family === 4) return isPrivateIpv4(address)
  if (family === 6) {
    const normalized = address.toLowerCase()
    return (
      !isLoopback(normalized) &&
      (normalized === '::' ||
        normalized.startsWith('fc') ||
        normalized.startsWith('fd') ||
        normalized.startsWith('fe8') ||
        normalized.startsWith('fe9') ||
        normalized.startsWith('fea') ||
        normalized.startsWith('feb'))
    )
  }
  return true
}

async function defaultLookup(hostname: string): Promise<LookupAddress[]> {
  const entries = await dnsLookup(hostname, { all: true, verbatim: true })
  return entries.map((entry) => ({
    address: entry.address,
    family: entry.family === 6 ? 6 : 4
  }))
}

export function createSafeMcpFetch(options: SafeMcpFetchOptions = {}): McpFetch {
  const fetchImpl = options.fetch ?? fetch
  const lookup = options.lookup ?? defaultLookup
  const maxRedirects = options.maxRedirects ?? 5

  async function assertSafe(url: URL): Promise<void> {
    if (url.username.length > 0 || url.password.length > 0) throw new Error('MCP_URL_USERINFO')
    const loopbackHost = LOOPBACK_HOSTS.has(url.hostname.toLowerCase())
    if (url.protocol === 'http:' && !loopbackHost) throw new Error('MCP_URL_INSECURE')
    if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('MCP_URL_PROTOCOL')
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const addresses = isIP(host) ? [{ address: host, family: isIP(host) as 4 | 6 }] : await lookup(host)
    if (addresses.length === 0) throw new Error('MCP_URL_DNS_EMPTY')
    if (addresses.some((entry) => isPrivateAddress(entry.address) && !isLoopback(entry.address))) {
      throw new Error('MCP_URL_PRIVATE')
    }
    if (addresses.some((entry) => isLoopback(entry.address)) && !loopbackHost) {
      throw new Error('MCP_URL_PRIVATE')
    }
  }

  return async (input, init = {}) => {
    let url = new URL(input)
    let requestInit: RequestInit = { ...init, redirect: 'manual' }
    for (let redirects = 0; ; redirects += 1) {
      await assertSafe(url)
      const response = await fetchImpl(url, requestInit)
      if (![301, 302, 303, 307, 308].includes(response.status)) return response
      const location = response.headers.get('location')
      if (!location) return response
      if (redirects >= maxRedirects) {
        await response.body?.cancel().catch(() => undefined)
        throw new Error('MCP_REDIRECT_LIMIT')
      }
      const next = new URL(location, url)
      await response.body?.cancel().catch(() => undefined)
      if (response.status === 303) {
        const { body: _body, ...withoutBody } = requestInit
        requestInit = { ...withoutBody, method: 'GET' }
      }
      url = next
    }
  }
}
