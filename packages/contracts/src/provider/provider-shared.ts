import { z } from 'zod'

type Ipv4 = readonly [number, number, number, number]

const LOOPBACK_PROVIDER_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]'])

/** 解析点分十进制 IPv4，逐段校验不超过 255。 */
function parseIpv4(host: string): Ipv4 | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!match) return null
  const octets = match.slice(1).map(Number)
  if (octets.some((octet) => octet > 255)) return null
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!]
}

/** 私网、环回、链路本地与保留地址一律视为内网，阻止探测宿主服务。 */
function isPrivateIpv4([first, second]: Ipv4): boolean {
  return (
    first === 0 ||
    first === 10 ||
    (first === 100 && second >= 64 && second <= 127) ||
    first === 127 ||
    (first === 169 && second === 254) ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    first >= 224
  )
}

/** 解析带方括号的 IPv6，:: 只能出现一次，展开后固定 8 组。 */
function parseIpv6(host: string): number[] | null {
  if (!host.startsWith('[') || !host.endsWith(']')) return null
  const literal = host.slice(1, -1)
  if (!literal.includes(':')) return null
  const halves = literal.split('::')
  if (halves.length > 2) return null
  const parseGroups = (value: string): number[] | null =>
    value === ''
      ? []
      : value
          .split(':')
          .map((group) => (/^[0-9a-f]{1,4}$/i.test(group) ? Number.parseInt(group, 16) : Number.NaN))
  const head = parseGroups(halves[0]!)
  const tail = halves.length === 2 ? parseGroups(halves[1]!) : []
  if (!head || !tail) return null
  const missing = halves.length === 2 ? 8 - head.length - tail.length : 0
  if (missing < 0) return null
  const groups = halves.length === 2 ? [...head, ...new Array<number>(missing).fill(0), ...tail] : head
  if (groups.length !== 8) return null
  if (groups.some((group) => !Number.isInteger(group) || group < 0 || group > 0xffff)) return null
  return groups
}

/** 识别 IPv4 映射与兼容地址，避免用 IPv6 形式绕过内网拦截。 */
function embeddedIpv4(groups: number[]): Ipv4 | null {
  const leadingZeros = (count: number): boolean => groups.slice(0, count).every((group) => group === 0)
  let value: number
  if (leadingZeros(5) && groups[5] === 0xffff) {
    value = groups[6]! * 0x10000 + groups[7]!
  } else if (leadingZeros(4) && groups[4] === 0xffff) {
    value = groups[6]! * 0x10000 + groups[7]!
  } else if (leadingZeros(6)) {
    value = groups[6]! * 0x10000 + groups[7]!
  } else {
    return null
  }
  return [value >>> 24, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff]
}

function normalizedHost(hostname: string): string {
  return hostname.toLowerCase().replace(/\.+$/, '')
}

/** 配置与运行时共用同一 host 分类，loopback 只允许调用方显式放行的本机场景。 */
export function isLoopbackProviderHost(hostname: string): boolean {
  return LOOPBACK_PROVIDER_HOSTS.has(normalizedHost(hostname))
}

/** 阻止内网与元数据地址：环回仅由调用方在显式放行场景中使用。 */
export function isBlockedProviderHost(hostname: string): boolean {
  const host = normalizedHost(hostname)
  if (isLoopbackProviderHost(host)) return false
  if (host.endsWith('.localhost') || host.endsWith('.local') || host === 'metadata.google.internal') {
    return true
  }
  const ipv4 = parseIpv4(host)
  if (ipv4) return isPrivateIpv4(ipv4)
  const groups = parseIpv6(host)
  if (!groups) return false
  const embedded = embeddedIpv4(groups)
  if (embedded) return isPrivateIpv4(embedded)
  if ((groups[0]! & 0xfe00) === 0xfc00) return true
  if ((groups[0]! & 0xffc0) === 0xfe80) return true
  if ((groups[0]! & 0xff00) === 0xff00) return true
  return false
}

/** 供应商地址只允许 HTTPS；HTTP 仅限环回，且禁止 URL 内嵌凭据与内网主机。 */
export const providerBaseUrlSchema = z
  .string()
  .url()
  .max(500)
  .refine(
    (value) => {
      let url: URL
      try {
        url = new URL(value)
      } catch {
        return false
      }
      if (url.username || url.password) return false
      if (isBlockedProviderHost(url.hostname)) return false
      return url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackProviderHost(url.hostname))
    },
    { message: 'provider URL must use HTTPS or loopback HTTP' }
  )

/** 密钥引用 ID；明文密钥不进入配置，只保存对本地安全存储的引用。 */
export const providerSecretRefSchema = z.string().regex(/^sec_[0-9A-HJKMNP-TV-Z]{26}$/)
