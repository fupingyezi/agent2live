import { existsSync, realpathSync, statSync } from 'node:fs'
import { extname, isAbsolute, relative, resolve, sep } from 'node:path'

const ALLOWED = new Set(['.json', '.moc3', '.png', '.jpg', '.jpeg', '.webp', '.wav', '.mp3', '.ogg'])

const TYPES: Record<string, string> = {
  '.json': 'application/json',
  '.moc3': 'application/octet-stream',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg'
}

export function contentTypeFor(file: string): string | null {
  return TYPES[extname(file).toLowerCase()] ?? null
}

function decodedRawPath(rawUrl: string): string | null {
  const match = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*(\/[^?#]*)?/i.exec(rawUrl)
  if (!match) return null
  try {
    return decodeURIComponent(match[1] ?? '')
  } catch {
    return null
  }
}

/**
 * Parses an `agent2live-model://models/<relative-path>` request URL into the
 * relative path consumed by {@link resolveContainedFile}. Returns null for any
 * malformed URL, unexpected scheme/host, malformed percent-encoding, NUL, or
 * dot-segment traversal. The raw path is inspected before the WHATWG URL parser
 * normalizes `..` and `%2e%2e` away.
 */
export function modelPathFromUrl(rawUrl: string): string | null {
  let url: URL
  try {
    url = new URL(rawUrl)
  } catch {
    return null
  }
  if (url.protocol !== 'agent2live-model:') return null
  if (url.host !== 'models') return null
  const rawPath = decodedRawPath(rawUrl)
  if (rawPath === null) return null
  if (rawPath.includes('\0') || rawPath.split('/').includes('..')) return null
  let path: string
  try {
    path = decodeURIComponent(url.pathname.replace(/^\/+/, ''))
  } catch {
    return null
  }
  return path.length > 0 ? path : null
}

/**
 * Tries every trusted root in order. Each root applies the same containment and
 * allowlist rules, so a path that is unsafe for one root is never resolved by a
 * later root that happens to contain it.
 */
export function resolveContainedFileInRoots(roots: readonly string[], relativePath: string): string | null {
  for (const root of roots) {
    const file = resolveContainedFile(root, relativePath)
    if (file !== null) return file
  }
  return null
}

export function resolveContainedFile(root: string, relativePath: string): string | null {
  try {
    if (!relativePath || relativePath.includes('\0') || relativePath.includes('\\')) return null
    if (relativePath.split('/').includes('..')) return null
    const ext = extname(relativePath).toLowerCase()
    if (!ALLOWED.has(ext)) return null
    if (relativePath.startsWith('/') || isAbsolute(relativePath)) return null
    const rootAbs = resolve(root)
    const rootReal = realpathSync(rootAbs)
    if (!statSync(rootReal).isDirectory()) return null
    const target = resolve(rootAbs, relativePath)
    const rel = relative(rootAbs, target)
    if (!rel || rel.startsWith('..') || isAbsolute(rel) || rel.split(sep).includes('..')) return null
    if (!existsSync(target) || !statSync(target).isFile()) return null
    const targetReal = realpathSync(target)
    const relReal = relative(rootReal, targetReal)
    if (!relReal || relReal.startsWith('..') || isAbsolute(relReal)) return null
    return target
  } catch {
    return null
  }
}
