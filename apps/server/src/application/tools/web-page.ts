import { lookup } from 'node:dns/promises'
import { get } from 'node:https'
import { BlockList, isIP } from 'node:net'
import { Readable } from 'node:stream'
import { AppError } from '../../platform/errors'

const privateAddresses = new BlockList()

for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3]
] as const)
  privateAddresses.addSubnet(network, prefix)

const globalIpv6 = new BlockList()

globalIpv6.addSubnet('2000::', 3, 'ipv6')
privateAddresses.addSubnet('2001::', 23, 'ipv6')
privateAddresses.addSubnet('2001:db8::', 32, 'ipv6')
privateAddresses.addSubnet('2002::', 16, 'ipv6')
privateAddresses.addSubnet('3fff::', 20, 'ipv6')

function publicAddress(address: string): boolean {
  if (isIP(address) === 4) return !privateAddresses.check(address)
  return isIP(address) === 6 && globalIpv6.check(address, 'ipv6') && !privateAddresses.check(address, 'ipv6')
}

/** 先检查网址语法和字面地址；联网前还需校验 DNS 的全部解析结果。 */
export function publicWebUrl(value: string): URL | null {
  if (!URL.canParse(value) || value.length > 2048 || /[\s\\]/u.test(value)) return null
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return null
  const hostname = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '')
  if (
    isIP(hostname)
      ? !publicAddress(hostname)
      : !hostname.includes('.') || /\.(localhost|local|internal|home\.arpa|onion)$/.test(hostname)
  )
    return null
  url.hash = ''
  return url.href.length <= 2048 ? url : null
}

interface Address {
  address: string
  family: number
}

interface PageOptions {
  lookup?: (host: string) => Promise<Address[]>
  request?: (url: URL, address: Address, signal: AbortSignal) => Promise<Response>
}

function requestPage(url: URL, target: Address, signal: AbortSignal): Promise<Response> {
  // 连接只使用已校验的 IP；TLS 证书与 HTTP Host 仍按原域名校验。
  return new Promise((resolve, reject) => {
    const request = get(
      url,
      {
        signal,
        agent: false,
        family: target.family,
        lookup: (_host, _options, done) => done(null, target.address, target.family),
        headers: { Accept: 'text/plain, text/html', 'Accept-Encoding': 'identity' }
      },
      (response) => {
        const headers = new Headers()
        for (const key of ['location', 'content-type', 'content-length', 'content-encoding']) {
          const value = response.headers[key]
          if (typeof value === 'string') headers.set(key, value)
        }
        const status = response.statusCode ?? 500
        if (status !== 200) {
          response.destroy()
          resolve(new Response(null, { status: status >= 200 && status <= 599 ? status : 500, headers }))
          return
        }
        resolve(new Response(Readable.toWeb(response) as ReadableStream<Uint8Array>, { status, headers }))
      }
    )
    request.on('error', reject)
  })
}

function blocked(): AppError {
  return new AppError('TOOL_EXECUTION_BLOCKED', { detail: '仅支持限长的公网 HTTPS 文本网页。' })
}

function visibleText(html: string): string {
  const parts: string[] = []
  let hidden = ''
  for (const [token] of html.matchAll(/<[^<>]*>|[^<>]+/g)) {
    if (!token.startsWith('<')) {
      if (!hidden) parts.push(token)
      continue
    }
    const tag = /^<(\/?)(script|style|template|noscript|head)\b/i.exec(token)
    if (!tag) continue
    const name = tag[2]!.toLowerCase()
    if (!tag[1] && !hidden) hidden = name
    if (tag[1] && hidden === name) hidden = ''
  }
  return parts
    .join(' ')
    .replaceAll('&nbsp;', ' ')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
}

const MAX_PAGE_BYTES = 512 * 1024

async function readText(response: Response) {
  const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase()
  const encoding = response.headers.get('content-encoding')
  if (
    response.status !== 200 ||
    !response.body ||
    (type !== 'text/plain' && type !== 'text/html') ||
    (encoding && encoding !== 'identity') ||
    Number(response.headers.get('content-length')) > MAX_PAGE_BYTES
  ) {
    await response.body?.cancel()
    throw blocked()
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > MAX_PAGE_BYTES) throw blocked()
      text += decoder.decode(value, { stream: true })
    }
    text += decoder.decode()
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  const result = (type === 'text/html' ? visibleText(text) : text).replace(/\s+/g, ' ').trim().slice(0, 6000)
  if (!result) throw blocked()
  return result
}

async function followRedirects(input: string, signal: AbortSignal, options: PageOptions) {
  const resolve = options.lookup ?? ((host: string) => lookup(host, { all: true }))
  const request = options.request ?? requestPage

  let url = publicWebUrl(input)
  for (let redirects = 0; url && redirects <= 3; redirects++) {
    signal.throwIfAborted()
    const host = url.hostname.replace(/^\[|\]$/g, '')
    const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await resolve(host)
    if (!addresses[0] || addresses.some((item) => !publicAddress(item.address))) throw blocked()
    signal.throwIfAborted()
    const response = await request(url, addresses[0], signal)
    if (![301, 302, 303, 307, 308].includes(response.status))
      return { url: url.href, text: await readText(response) }
    await response.body?.cancel()
    const location = response.headers.get('location')
    url = location ? publicWebUrl(new URL(location, url).href) : null
  }
  throw blocked()
}

export async function readPublicPage(
  input: string,
  cancellation: AbortSignal,
  options: PageOptions = {}
): Promise<{ url: string; text: string }> {
  const signal = AbortSignal.any([cancellation, AbortSignal.timeout(10000)])
  let stop: () => void
  const interrupted = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason)
    signal.addEventListener('abort', stop, { once: true })
  })
  try {
    return await Promise.race([followRedirects(input, signal, options), interrupted])
  } catch (error) {
    if (cancellation.aborted) throw new AppError('AGENT_RUN_CANCELLED')
    if (signal.aborted) throw new AppError('TOOL_TIMEOUT')
    if (error instanceof AppError) throw error
    throw new AppError('TOOL_SOURCE_UNAVAILABLE', { detail: '网页暂时无法读取。' })
  } finally {
    signal.removeEventListener('abort', stop!)
  }
}
