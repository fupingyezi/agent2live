import type Database from 'better-sqlite3'
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join, posix, sep } from 'node:path'
import {
  hashCanonical,
  sha256Hex,
  skillManifestSchema,
  type SkillManifest
} from '@agent2live/contracts'
import { AppError } from '../../platform/errors'
import type { Clock } from '../../platform/services/clock'
import { inspectSkillZip, validateSkillArchiveEntries, type SkillArchiveEntry } from './archive'

export interface SkillPreviewFile {
  path: string
  bytes: number
  sha256: string
}

export interface SkillInstallPreview {
  id: string
  version: string
  title: string
  description: string
  manifest: SkillManifest
  files: SkillPreviewFile[]
  contentHash: string
  source: 'custom'
  includedInPet: true
  modelInvocable: boolean
  userInvocable: boolean
  packageEntries: SkillArchiveEntry[]
}

export interface InstalledSkill {
  id: string
  version: string
  title: string
  contentHash: string
  source: 'custom'
  includedInPet: true
  modelInvocable: boolean
  userInvocable: boolean
  enabled: boolean
}

export interface SkillInstaller {
  previewDirectory(directory: string): Promise<SkillInstallPreview>
  previewZip(bytes: Uint8Array): Promise<SkillInstallPreview>
  install(preview: SkillInstallPreview): Promise<InstalledSkill>
  list(): InstalledSkill[]
  delete(id: string, version: string): Promise<void>
}

export interface SkillInstallerOptions {
  db: Database.Database
  dataDir: string
  clock: Clock
}

const MANIFEST_NAME = 'manifest.json'
const SKILL_ENTRY = 'SKILL.md'
const MAX_MANIFEST_BYTES = 65_536
const MAX_FILE_BYTES = 1_048_576
const MAX_TOTAL_BYTES = 8_388_608

function invalid(reason: string): AppError {
  return new AppError('SKILL_INVALID', { reason })
}

function safePath(path: string): string {
  if (
    path.length === 0 ||
    path.startsWith('/') ||
    path.includes('\\') ||
    path.includes('\0') ||
    /^[A-Za-z]:/.test(path)
  ) {
    throw invalid('unsafe_path')
  }
  const normalized = posix.normalize(path)
  if (normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    throw invalid('unsafe_path')
  }
  return normalized
}

function parseManifest(bytes: Uint8Array): SkillManifest {
  if (bytes.byteLength > MAX_MANIFEST_BYTES) throw invalid('manifest_too_large')
  try {
    const parsed = skillManifestSchema.safeParse(JSON.parse(new TextDecoder().decode(bytes)) as unknown)
    if (!parsed.success) throw invalid('invalid_manifest')
    return parsed.data
  } catch (error) {
    if (error instanceof AppError) throw error
    throw invalid('invalid_manifest')
  }
}

function hashOf(manifest: SkillManifest, files: readonly SkillArchiveEntry[]): string {
  return hashCanonical({
    manifest,
    files: files
      .map((file) => ({ path: file.path, sha256: sha256Hex(file.bytes) }))
      .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
  })
}

function declaredPaths(manifest: SkillManifest): string[] {
  return [manifest.instructions, ...manifest.references, ...manifest.resources]
}

function previewOf(manifest: SkillManifest, entries: readonly SkillArchiveEntry[]): SkillInstallPreview {
  const pathSet = new Map(entries.map((entry) => [entry.path, entry]))
  const files: SkillArchiveEntry[] = []
  for (const path of declaredPaths(manifest)) {
    const normalized = safePath(path)
    const entry = pathSet.get(normalized)
    if (!entry) throw invalid(`missing_file:${normalized}`)
    files.push(entry)
  }
  const totalBytes = files.reduce((sum, entry) => sum + entry.bytes.byteLength, 0)
  if (totalBytes > Math.min(manifest.limits.maxTotalBytes, MAX_TOTAL_BYTES)) {
    throw new AppError('SKILL_PACKAGE_TOO_LARGE')
  }
  return {
    id: manifest.id,
    version: manifest.version,
    title: manifest.title,
    description: manifest.description ?? '',
    manifest,
    files: files.map((entry) => ({
      path: entry.path,
      bytes: entry.bytes.byteLength,
      sha256: sha256Hex(entry.bytes)
    })),
    contentHash: hashOf(manifest, files),
    source: 'custom',
    includedInPet: true,
    modelInvocable: manifest.invocation?.model ?? true,
    userInvocable: manifest.invocation?.user ?? true,
    packageEntries: files
  }
}

function readDirectory(directory: string): { manifest: SkillManifest; entries: SkillArchiveEntry[] } {
  let root: string
  try {
    root = realpathSync(directory)
  } catch {
    throw invalid('source_not_directory')
  }
  const manifestPath = join(root, MANIFEST_NAME)
  const manifestStat = lstatSync(manifestPath, { throwIfNoEntry: false })
  if (!manifestStat || manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
    throw invalid('missing_manifest')
  }
  const manifest = parseManifest(readFileSync(manifestPath))
  const entries: SkillArchiveEntry[] = []
  for (const path of declaredPaths(manifest)) {
    const normalized = safePath(path)
    const full = join(root, normalized)
    const stat = lstatSync(full, { throwIfNoEntry: false })
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
      if (normalized === manifest.instructions) {
        const fallback = join(root, SKILL_ENTRY)
        const fallbackStat = lstatSync(fallback, { throwIfNoEntry: false })
        if (fallbackStat?.isFile() && !fallbackStat.isSymbolicLink()) {
          entries.push({ path: normalized, bytes: readFileSync(fallback) })
          continue
        }
      }
      throw invalid(`missing_file:${normalized}`)
    }
    const real = realpathSync(full)
    if (real !== full && !real.startsWith(`${root}${sep}`)) throw invalid('unsafe_path')
    if (stat.size > Math.min(MAX_FILE_BYTES, manifest.limits.maxReferenceBytes)) {
      throw new AppError('SKILL_PACKAGE_TOO_LARGE')
    }
    entries.push({ path: normalized, bytes: readFileSync(full) })
  }
  return { manifest, entries }
}

function writeVersion(dataDir: string, preview: SkillInstallPreview): boolean {
  const root = join(dataDir, 'skills', preview.id)
  const target = join(root, preview.version)
  const temp = join(root, `.${preview.version}.${randomUUID()}.tmp`)
  mkdirSync(root, { recursive: true, mode: 0o700 })
  try {
    const existing = lstatSync(target, { throwIfNoEntry: false })
    if (existing) return false
    mkdirSync(temp, { recursive: false, mode: 0o700 })
    writeFileSync(join(temp, MANIFEST_NAME), `${JSON.stringify(preview.manifest, null, 2)}\n`, {
      mode: 0o600
    })
    for (const file of preview.packageEntries) {
      const full = join(temp, file.path)
      mkdirSync(dirname(full), { recursive: true, mode: 0o700 })
      writeFileSync(full, file.bytes, { mode: 0o600 })
    }
    renameSync(temp, target)
    return true
  } catch (error) {
    rmSync(temp, { recursive: true, force: true })
    throw error
  }
}

export function createSkillInstaller(options: SkillInstallerOptions): SkillInstaller {
  const { db, dataDir, clock } = options

  async function install(preview: SkillInstallPreview): Promise<InstalledSkill> {
    const now = clock.now()
    const existing = db
      .prepare('select hash, lifecycle from agent_skills where id = ? and version = ?')
      .get(preview.id, preview.version) as { hash: string; lifecycle: string } | undefined
    if (existing && existing.hash !== preview.contentHash) throw new AppError('SKILL_HASH_CHANGED')
    const createdDirectory = writeVersion(dataDir, preview)
    if (!existing || existing.lifecycle === 'deleted') {
      try {
        db.transaction(() => {
          db.prepare(
            `insert into agent_skills
             (id, version, hash, manifest_json, status, created_at, source, included_in_pet,
              model_invocable, user_invocable, lifecycle, approved_at, approval_source)
             values (?, ?, ?, ?, 'active', ?, 'custom', 1, ?, ?, 'active', ?, 'manual')
             on conflict(id, version) do update set
               hash = excluded.hash,
               manifest_json = excluded.manifest_json,
               status = 'active',
               source = 'custom',
               included_in_pet = 1,
               model_invocable = excluded.model_invocable,
               user_invocable = excluded.user_invocable,
               lifecycle = 'active',
               approved_at = excluded.approved_at,
               approval_source = 'manual'`
          ).run(
            preview.id,
            preview.version,
            preview.contentHash,
            JSON.stringify(preview.manifest),
            now,
            preview.modelInvocable ? 1 : 0,
            preview.userInvocable ? 1 : 0,
            now
          )
          db.prepare(
            `insert into pet_extension_settings
             (extension_kind, extension_id, version, content_hash, enabled, row_version, updated_at)
             values ('skill', ?, ?, ?, 0, 1, ?)
             on conflict(extension_kind, extension_id, version) do nothing`
          ).run(preview.id, preview.version, preview.contentHash, now)
        })()
      } catch (error) {
        if (createdDirectory) {
          rmSync(join(dataDir, 'skills', preview.id, preview.version), {
            recursive: true,
            force: true
          })
        }
        throw error
      }
    }
    return {
      id: preview.id,
      version: preview.version,
      title: preview.title,
      contentHash: preview.contentHash,
      source: 'custom',
      includedInPet: true,
      modelInvocable: preview.modelInvocable,
      userInvocable: preview.userInvocable,
      enabled: false
    }
  }

  return {
    async previewDirectory(directory) {
      const { manifest, entries } = readDirectory(directory)
      return previewOf(manifest, entries)
    },
    async previewZip(bytes) {
      const entries = inspectSkillZip(bytes)
      const manifestEntry = entries.find((entry) => entry.path === MANIFEST_NAME)
      if (!manifestEntry) throw invalid('missing_manifest')
      return previewOf(parseManifest(manifestEntry.bytes), entries)
    },
    install,
    list() {
      const rows = db
        .prepare(
          `select s.id, s.version, s.hash, s.manifest_json, s.model_invocable, s.user_invocable,
                  coalesce(p.enabled, 0) as enabled
           from agent_skills s
           left join pet_extension_settings p
             on p.extension_kind = 'skill' and p.extension_id = s.id
            and p.version = s.version and p.content_hash = s.hash
           where s.source = 'custom' and s.included_in_pet = 1 and s.lifecycle = 'active'
           order by s.id asc, s.version asc`
        )
        .all() as Array<{
        id: string
        version: string
        hash: string
        manifest_json: string
        model_invocable: number
        user_invocable: number
        enabled: number
      }>
      return rows.map((row) => {
        const manifest = skillManifestSchema.parse(JSON.parse(row.manifest_json) as unknown)
        return {
          id: row.id,
          version: row.version,
          title: manifest.title,
          contentHash: row.hash,
          source: 'custom',
          includedInPet: true,
          modelInvocable: row.model_invocable === 1,
          userInvocable: row.user_invocable === 1,
          enabled: row.enabled === 1
        }
      })
    },
    async delete(id, version) {
      const updated = db
        .prepare(
          `update agent_skills set lifecycle = 'deleted'
           where id = ? and version = ? and lifecycle = 'active'`
        )
        .run(id, version)
      if (updated.changes !== 1) throw new AppError('SKILL_NOT_FOUND')
    }
  }
}
