import { posix } from 'node:path'
import { unzipSync } from 'fflate'

export interface SkillArchiveEntry {
  path: string
  bytes: Uint8Array
}

export interface SkillArchiveLimits {
  compressedBytes?: number
  maxEntries?: number
  maxFileBytes?: number
  maxTotalBytes?: number
  maxRatio?: number
}

const DEFAULTS = {
  maxEntries: 200,
  maxFileBytes: 1_048_576,
  maxTotalBytes: 8_388_608,
  maxRatio: 100
} as const

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true })
const TEXT_PATH = /\.(?:md|txt|json|ya?ml)$/i

export class SkillArchiveError extends Error {
  constructor(readonly code: 'SKILL_PACKAGE_INVALID' | 'SKILL_PACKAGE_TOO_LARGE') {
    super(code)
    this.name = 'SkillArchiveError'
  }
}

function normalizedPath(path: string): string {
  if (
    path.length === 0 ||
    path.includes('\\') ||
    path.includes('\0') ||
    path.startsWith('/') ||
    /^[A-Za-z]:/.test(path)
  ) {
    throw new SkillArchiveError('SKILL_PACKAGE_INVALID')
  }
  const normalized = posix.normalize(path)
  if (normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    throw new SkillArchiveError('SKILL_PACKAGE_INVALID')
  }
  return normalized
}

export function validateSkillArchiveEntries(
  entries: readonly SkillArchiveEntry[],
  limits: SkillArchiveLimits = {}
): SkillArchiveEntry[] {
  const maxEntries = limits.maxEntries ?? DEFAULTS.maxEntries
  const maxFileBytes = limits.maxFileBytes ?? DEFAULTS.maxFileBytes
  const maxTotalBytes = limits.maxTotalBytes ?? DEFAULTS.maxTotalBytes
  const maxRatio = limits.maxRatio ?? DEFAULTS.maxRatio
  if (entries.length > maxEntries) throw new SkillArchiveError('SKILL_PACKAGE_TOO_LARGE')

  const seen = new Set<string>()
  const normalized: SkillArchiveEntry[] = []
  let totalBytes = 0
  for (const entry of entries) {
    const path = normalizedPath(entry.path)
    if (seen.has(path)) throw new SkillArchiveError('SKILL_PACKAGE_INVALID')
    seen.add(path)
    if (entry.bytes.byteLength > maxFileBytes) throw new SkillArchiveError('SKILL_PACKAGE_TOO_LARGE')
    totalBytes += entry.bytes.byteLength
    if (totalBytes > maxTotalBytes) throw new SkillArchiveError('SKILL_PACKAGE_TOO_LARGE')
    if (TEXT_PATH.test(path)) {
      try {
        STRICT_UTF8.decode(entry.bytes)
      } catch {
        throw new SkillArchiveError('SKILL_PACKAGE_INVALID')
      }
    }
    normalized.push({ path, bytes: entry.bytes })
  }
  if (limits.compressedBytes !== undefined && limits.compressedBytes > 0) {
    if (totalBytes / limits.compressedBytes > maxRatio) {
      throw new SkillArchiveError('SKILL_PACKAGE_TOO_LARGE')
    }
  }
  return normalized.sort((left, right) => (left.path === right.path ? 0 : left.path < right.path ? -1 : 1))
}

export function inspectSkillZip(bytes: Uint8Array, limits: SkillArchiveLimits = {}): SkillArchiveEntry[] {
  const maxEntries = limits.maxEntries ?? DEFAULTS.maxEntries
  const maxFileBytes = limits.maxFileBytes ?? DEFAULTS.maxFileBytes
  const maxTotalBytes = limits.maxTotalBytes ?? DEFAULTS.maxTotalBytes
  const maxRatio = limits.maxRatio ?? DEFAULTS.maxRatio
  const seen = new Set<string>()
  let totalBytes = 0
  let limitFailure = false
  const tooLarge = (): never => {
    limitFailure = true
    throw new SkillArchiveError('SKILL_PACKAGE_TOO_LARGE')
  }
  let archived: Record<string, Uint8Array>
  try {
    archived = unzipSync(bytes, {
      filter: (entry) => {
        if (seen.size >= maxEntries) tooLarge()
        const path = normalizedPath(entry.name)
        if (seen.has(path)) throw new SkillArchiveError('SKILL_PACKAGE_INVALID')
        seen.add(path)
        if (entry.originalSize > maxFileBytes) tooLarge()
        totalBytes += entry.originalSize
        if (totalBytes > maxTotalBytes) tooLarge()
        if (entry.size > 0 && entry.originalSize / entry.size > maxRatio) {
          tooLarge()
        }
        return true
      }
    })
  } catch {
    if (limitFailure || seen.size > maxEntries || totalBytes > maxTotalBytes) {
      throw new SkillArchiveError('SKILL_PACKAGE_TOO_LARGE')
    }
    throw new SkillArchiveError('SKILL_PACKAGE_INVALID')
  }
  return validateSkillArchiveEntries(
    Object.entries(archived)
      .filter(([path, contents]) => !(path.endsWith('/') && contents.byteLength === 0))
      .map(([path, contents]) => ({ path, bytes: contents })),
    { ...limits, compressedBytes: limits.compressedBytes ?? bytes.byteLength }
  )
}
