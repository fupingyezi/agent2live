import { readFileSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'

export interface ReporterArgs {
  source: 'claude' | 'codex'
  installationId: string
  descriptorPath: string
}

export interface ReporterRuntime {
  baseUrl: string
  credential: string
}

const ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/
const MAX_DESCRIPTOR_BYTES = 128 * 1024

const KNOWN_FLAGS = new Set(['--source', '--installation-id', '--descriptor'])

export function parseReporterArgs(argv: readonly string[]): ReporterArgs | null {
  if (argv.length !== 6) return null
  const values = new Map<string, string>()
  for (let index = 0; index < argv.length; index += 2) {
    const flag = argv[index]!
    const value = argv[index + 1]!
    if (!KNOWN_FLAGS.has(flag) || values.has(flag)) return null
    values.set(flag, value)
  }
  const source = values.get('--source')
  if (source !== 'claude' && source !== 'codex') return null
  const installationId = values.get('--installation-id') ?? ''
  if (!ID_PATTERN.test(installationId)) return null
  const descriptorPath = values.get('--descriptor') ?? ''
  if (!isAbsolute(descriptorPath)) return null
  return { source, installationId, descriptorPath }
}

function isLoopbackBaseUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false
  try {
    const url = new URL(value)
    return (
      url.protocol === 'http:' &&
      url.hostname === '127.0.0.1' &&
      url.username === '' &&
      url.password === '' &&
      (url.pathname === '/' || url.pathname === '')
    )
  } catch {
    return false
  }
}

export function loadReporterRuntime(args: ReporterArgs): ReporterRuntime | null {
  try {
    const stat = statSync(args.descriptorPath)
    if (!stat.isFile() || stat.size > MAX_DESCRIPTOR_BYTES) return null
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) return null
    const parsed = JSON.parse(readFileSync(args.descriptorPath, 'utf8')) as {
      schemaVersion?: unknown
      baseUrl?: unknown
      sources?: Record<string, { installationId?: unknown; credential?: unknown } | undefined>
    }
    if (parsed.schemaVersion !== 'hook-runtime/1') return null
    if (!isLoopbackBaseUrl(parsed.baseUrl)) return null
    const entry = parsed.sources?.[args.source]
    if (entry === undefined) return null
    if (entry.installationId !== args.installationId) return null
    if (
      typeof entry.credential !== 'string' ||
      entry.credential.length < 16 ||
      entry.credential.length > 256
    ) {
      return null
    }
    return { baseUrl: new URL(parsed.baseUrl).origin, credential: entry.credential }
  } catch {
    return null
  }
}
