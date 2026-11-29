import { randomUUID } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  type Stats
} from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { AgentRuntimeError } from '@agent2live/agent-runtime'
import { hashCanonical, sha256Hex, skillManifestSchema, type SkillManifest } from '@agent2live/contracts'

export interface InstallBundledSkillsInput {
  sourceDir: string
  dataDir: string
}

interface DeclaredFile {
  path: string
  bytes: Buffer
}

interface BundledSkillSource {
  manifest: SkillManifest
  files: DeclaredFile[]
  hash: string
}

const MANIFEST_NAME = 'manifest.json'

/** Skill 入口在仓库内沿用 SKILL.md 命名；安装后的清单只认 instructions.md。 */
const INSTRUCTIONS_TARGET = 'instructions.md'

const SKILL_ENTRY_SOURCE = 'SKILL.md'

/** 与存储层读取清单的上限一致：超过这个大小的清单永远不会被加载。 */
const MAX_MANIFEST_BYTES = 65_536

/** 指令会进入每一步上下文，运行时另有 256 KiB 硬上限。 */
const MAX_INSTRUCTIONS_BYTES = 262_144

/** 存储层对单个非引用文件的硬上限。 */
const MAX_FILE_BYTES = 1_048_576

/** 存储层对所有声明文件的总量硬上限。 */
const MAX_TOTAL_BYTES = 8_388_608

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true })

function invalid(reason: string, details: Record<string, unknown> = {}): AgentRuntimeError {
  return new AgentRuntimeError('SKILL_INVALID', { reason, ...details })
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path)
  } catch {
    return null
  }
}

function isWithin(root: string, target: string): boolean {
  return target === root || target.startsWith(`${root}${sep}`)
}

/** 清单 schema 已限定声明路径；这里独立再校验一次，安装器不依赖调用方先跑过 schema。 */
function isSafeRelativePath(path: string): boolean {
  if (path.length === 0 || path.startsWith('/') || path.includes('\\') || path.includes('\0')) {
    return false
  }
  return path.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
}

function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return STRICT_UTF8.decode(bytes)
  } catch {
    return null
  }
}

function comparePaths(left: string, right: string): number {
  if (left === right) return 0
  return left < right ? -1 : 1
}

/** 声明路径的每一级都必须是普通目录或普通文件；任何符号链接都终止安装。 */
function assertNoSymlinkPath(rootReal: string, relativePath: string): void {
  let current = rootReal
  for (const segment of relativePath.split('/')) {
    current = join(current, segment)
    const stat = lstatOrNull(current)
    if (stat?.isSymbolicLink()) throw invalid(`symlink_file:${relativePath}`)
  }
}

function readDeclaredFile(rootReal: string, relativePath: string, maxBytes: number): Buffer {
  if (!isSafeRelativePath(relativePath)) throw invalid(`unsafe_path:${relativePath}`)
  assertNoSymlinkPath(rootReal, relativePath)
  const full = join(rootReal, relativePath)
  const stat = lstatOrNull(full)
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) throw invalid(`missing_file:${relativePath}`)
  if (stat.size > maxBytes) throw invalid(`file_too_large:${relativePath}`)
  try {
    if (!isWithin(rootReal, realpathSync(full))) throw invalid(`unsafe_path:${relativePath}`)
    const bytes = readFileSync(full)
    if (bytes.byteLength > maxBytes) throw invalid(`file_too_large:${relativePath}`)
    return bytes
  } catch (error) {
    if (error instanceof AgentRuntimeError) throw error
    throw invalid(`missing_file:${relativePath}`)
  }
}

function readManifest(directory: string): SkillManifest {
  const manifestPath = join(directory, MANIFEST_NAME)
  const stat = lstatOrNull(manifestPath)
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) throw invalid('missing_manifest')
  if (stat.size > MAX_MANIFEST_BYTES) throw invalid('manifest_too_large')
  let bytes: Buffer
  try {
    bytes = readFileSync(manifestPath)
  } catch {
    throw invalid('missing_manifest')
  }
  if (bytes.byteLength > MAX_MANIFEST_BYTES) throw invalid('manifest_too_large')
  const text = decodeUtf8(bytes)
  if (text === null) throw invalid('manifest_not_utf8')
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    throw invalid('invalid_manifest')
  }
  const manifest = skillManifestSchema.safeParse(parsed)
  if (!manifest.success) throw invalid('invalid_manifest')
  return manifest.data
}

/** 指令源文件允许使用仓库约定的 SKILL.md；安装路径仍固定为 instructions.md。 */
function instructionSourceOf(rootReal: string, manifest: SkillManifest): string {
  if (lstatOrNull(join(rootReal, manifest.instructions)) !== null) return manifest.instructions
  if (manifest.instructions === INSTRUCTIONS_TARGET) {
    if (lstatOrNull(join(rootReal, SKILL_ENTRY_SOURCE)) !== null) return SKILL_ENTRY_SOURCE
  }
  return manifest.instructions
}

function readDeclaredFiles(
  rootReal: string,
  manifest: SkillManifest,
  allowEntryFallback: boolean
): DeclaredFile[] {
  const declaredPaths = [manifest.instructions, ...manifest.references, ...manifest.resources]
  if (new Set(declaredPaths).size !== declaredPaths.length) throw invalid('duplicate_declaration')

  const maxFileBytes = Math.min(MAX_FILE_BYTES, manifest.limits.maxTotalBytes)
  const maxReferenceBytes = Math.min(manifest.limits.maxReferenceBytes, maxFileBytes)
  const maxInstructionBytes = Math.min(MAX_INSTRUCTIONS_BYTES, maxFileBytes)
  const files: DeclaredFile[] = []

  const instructionSource = allowEntryFallback
    ? instructionSourceOf(rootReal, manifest)
    : manifest.instructions
  const instructions = readDeclaredFile(rootReal, instructionSource, maxInstructionBytes)
  if (decodeUtf8(instructions) === null) throw invalid(`not_utf8:${manifest.instructions}`)
  files.push({ path: manifest.instructions, bytes: instructions })

  for (const path of manifest.references) {
    const bytes = readDeclaredFile(rootReal, path, maxReferenceBytes)
    if (decodeUtf8(bytes) === null) throw invalid(`not_utf8:${path}`)
    files.push({ path, bytes })
  }
  for (const path of manifest.resources) {
    files.push({ path, bytes: readDeclaredFile(rootReal, path, maxFileBytes) })
  }

  const totalBytes = files.reduce((sum, file) => sum + file.bytes.byteLength, 0)
  if (totalBytes > Math.min(manifest.limits.maxTotalBytes, MAX_TOTAL_BYTES)) {
    throw invalid('total_too_large')
  }
  return files
}

/** 与运行时相同的规范 hash：清单 + 已声明文件的路径与内容摘要，路径按字典序。 */
function skillHashOf(manifest: SkillManifest, files: readonly DeclaredFile[]): string {
  return hashCanonical({
    manifest,
    files: files
      .map((file) => ({ path: file.path, sha256: sha256Hex(file.bytes) }))
      .sort((left, right) => comparePaths(left.path, right.path))
  })
}

function readSourceSkill(skillDir: string, directoryName: string): BundledSkillSource {
  let rootReal: string
  try {
    rootReal = realpathSync(skillDir)
  } catch {
    throw invalid('source_not_directory', { source: directoryName })
  }
  const manifest = readManifest(rootReal)
  if (manifest.id !== directoryName) {
    throw invalid('id_mismatch', { source: directoryName, skillId: manifest.id })
  }
  const files = readDeclaredFiles(rootReal, manifest, true)
  return { manifest, files, hash: skillHashOf(manifest, files) }
}

/**
 * 读取已安装版本的规范 hash。缺失版本返回 null；存在但不可读或不合法返回 SKILL_INVALID，
 * 因为这类内容既不能确认和包内一致，也不能当作可保留的用户修改。
 */
function readInstalledHash(versionDir: string, id: string, version: string): string | null {
  const stat = lstatOrNull(versionDir)
  if (stat === null) return null
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw invalid('existing_not_directory', { skillId: id, version })
  }
  let rootReal: string
  try {
    rootReal = realpathSync(versionDir)
  } catch {
    throw invalid('existing_invalid', { skillId: id, version })
  }
  let manifest: SkillManifest
  try {
    manifest = readManifest(rootReal)
  } catch (error) {
    if (error instanceof AgentRuntimeError) {
      throw invalid('existing_invalid', { skillId: id, version, cause: error.details['reason'] })
    }
    throw error
  }
  if (manifest.id !== id || manifest.version !== version) {
    throw invalid('existing_manifest_mismatch', { skillId: id, version })
  }
  let files: DeclaredFile[]
  try {
    files = readDeclaredFiles(rootReal, manifest, false)
  } catch (error) {
    if (error instanceof AgentRuntimeError) {
      throw invalid('existing_invalid', { skillId: id, version, cause: error.details['reason'] })
    }
    throw error
  }
  return skillHashOf(manifest, files)
}

function ensureDirectory(path: string, reason: string): void {
  const stat = lstatOrNull(path)
  if (stat === null) {
    mkdirSync(path, { recursive: true, mode: 0o700 })
    return
  }
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw invalid(reason)
}

function writeSkillFiles(targetRoot: string, source: BundledSkillSource): void {
  writeFileSync(join(targetRoot, MANIFEST_NAME), `${JSON.stringify(source.manifest, null, 2)}\n`, {
    mode: 0o600
  })
  for (const file of source.files) {
    const full = join(targetRoot, file.path)
    mkdirSync(dirname(full), { recursive: true, mode: 0o700 })
    writeFileSync(full, file.bytes, { mode: 0o600 })
  }
}

function installSource(source: BundledSkillSource, dataDir: string): void {
  const skillsRoot = join(dataDir, 'skills')
  ensureDirectory(skillsRoot, 'unsafe_skills_root')
  const idDir = join(skillsRoot, source.manifest.id)
  ensureDirectory(idDir, 'unsafe_skill_dir')
  const versionDir = join(idDir, source.manifest.version)

  const existing = readInstalledHash(versionDir, source.manifest.id, source.manifest.version)
  if (existing !== null) {
    // 同版本目录已由用户持有：相同内容保持不动，不同内容保留用户版本而不是覆盖。
    return
  }

  const tempDir = join(idDir, `.${source.manifest.version}.${randomUUID()}.tmp`)
  try {
    mkdirSync(tempDir, { mode: 0o700 })
    writeSkillFiles(tempDir, source)
    if (readInstalledHash(tempDir, source.manifest.id, source.manifest.version) !== source.hash) {
      throw invalid('hash_mismatch', {
        skillId: source.manifest.id,
        version: source.manifest.version
      })
    }
    // 另一进程可能同时完成安装；先确认目标仍不存在，再原子替换。
    const raced = readInstalledHash(versionDir, source.manifest.id, source.manifest.version)
    if (raced !== null) return
    renameSync(tempDir, versionDir)
  } catch (error) {
    rmSync(tempDir, { recursive: true, force: true })
    if (error instanceof AgentRuntimeError) throw error
    const code = (error as NodeJS.ErrnoException).code
    // 另一个实例可能刚完成同一版本的安装：目标已出现时按现有内容收敛，而不是让启动失败。
    if (code === 'EEXIST' || code === 'ENOTEMPTY') {
      const raced = readInstalledHash(versionDir, source.manifest.id, source.manifest.version)
      if (raced !== null) return
    }
    throw invalid('install_failed', {
      skillId: source.manifest.id,
      version: source.manifest.version,
      code: code ?? 'unknown'
    })
  }
  // 安装后的目录再读一遍：rename 成功但内容不可读或 hash 漂移时不能把损坏版本留在磁盘。
  const installed = readInstalledHash(versionDir, source.manifest.id, source.manifest.version)
  if (installed !== source.hash) {
    throw invalid('hash_mismatch', { skillId: source.manifest.id, version: source.manifest.version })
  }
}

/**
 * 把随包 Skill 安装到数据目录的版本化布局。源目录只接受普通目录与普通文件；
 * 声明之外的源文件不会进入安装结果，已存在的同版本内容由用户所有，安装器不覆盖。
 */
export async function installBundledSkills(input: InstallBundledSkillsInput): Promise<void> {
  const sourceStat = lstatOrNull(input.sourceDir)
  if (!sourceStat || sourceStat.isSymbolicLink() || !sourceStat.isDirectory()) {
    throw invalid('missing_source')
  }
  let sourceRoot: string
  try {
    sourceRoot = realpathSync(input.sourceDir)
  } catch {
    throw invalid('missing_source')
  }

  const entries = readdirSync(sourceRoot, { withFileTypes: true }).sort((left, right) =>
    comparePaths(left.name, right.name)
  )
  const skills: BundledSkillSource[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue
    const full = join(sourceRoot, entry.name)
    const stat = lstatOrNull(full)
    if (stat === null) continue
    if (stat.isSymbolicLink()) throw invalid('symlink_source', { source: entry.name })
    if (!stat.isDirectory()) continue
    skills.push(readSourceSkill(full, entry.name))
  }
  if (skills.length === 0) throw invalid('empty_source')
  for (const skill of skills) installSource(skill, input.dataDir)
}
