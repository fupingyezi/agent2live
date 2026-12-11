import type Database from 'better-sqlite3'
import { lstatSync, readdirSync, readFileSync, realpathSync, type Stats } from 'node:fs'
import { join, sep } from 'node:path'
import {
  skillManifestSchema,
  skillRefSchema,
  type SkillDto,
  type SkillManifest,
  type SkillStatus
} from '@agent2live/contracts'
import {
  AgentRuntimeError,
  createSkillRuntime,
  type Clock,
  type IdGenerator,
  type LoadedSkill,
  type SkillApprovalRecord,
  type SkillFile,
  type SkillRef,
  type SkillStore
} from '@agent2live/agent-runtime'

/** 磁盘扫描的宿主级硬上限；清单声明的 limits 只能在此基础上收紧，不能放宽。 */
export interface DiskSkillFileLimits {
  maxEntries: number
  maxDepth: number
  maxManifestBytes: number
  maxFileBytes: number
  maxTotalBytes: number
}

const DEFAULT_FILE_LIMITS: DiskSkillFileLimits = {
  maxEntries: 200,
  maxDepth: 4,
  maxManifestBytes: 65_536,
  maxFileBytes: 1_048_576,
  maxTotalBytes: 8_388_608
}

/** 清单声明的限额上限与契约 schema 一致；缺失或非法值回退到硬上限。 */
const MAX_DECLARED_BYTES = 8_388_608

const STRICT_UTF8 = new TextDecoder('utf-8', { fatal: true })

const TEXT_EXTENSIONS = ['.md', '.txt'] as const

/**
 * 服务端磁盘 Skill 来源：每个数据目录只创建一个实例，读取与数据库管理共用同一配置。
 * Skill 行以 id/版本为主键，正常读取路径不生成标识；ids 与宿主运行时共享同一生成源。
 */
export interface DiskSkillStoreInput {
  dataDir: string
  db: Database.Database
  clock: Clock
  ids: IdGenerator
  fileLimits?: Partial<DiskSkillFileLimits>
}

/** Skill 的磁盘读取接口加上批准账本与待重审标记所需的数据库管理视图。 */
export interface DiskSkillStore extends SkillStore {
  listSkills(): Promise<SkillDto[]>
  getSkill(id: string, version: string): Promise<SkillDto | null>
  /** 磁盘上不存在该版本时返回 null（未知资源）；存在但不可读/不合法按 SKILL_INVALID 拒绝。 */
  approveSkill(id: string, version: string, expectedHash?: string): Promise<SkillDto | null>
  readApproval(ref: SkillRef): Promise<SkillApprovalRecord | null>
  activate(ref: SkillRef, hash: string): Promise<void>
  markPending(id: string, version: string, hash: string): Promise<void>
}

interface SkillRow {
  id: string
  version: string
  hash: string
  manifest_json: string
  status: SkillStatus
  created_at: number
  approved_at: number | null
  approval_source: 'manual' | 'auto_activation' | null
}

interface ManifestSource {
  manifest: unknown
}

interface EffectiveFileLimits {
  maxFileBytes: number
  maxReferenceBytes: number
  maxTotalBytes: number
}

interface WalkState {
  entries: number
  totalBytes: number
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path)
  } catch {
    return null
  }
}

/** 真实路径前缀比较按目录边界进行，避免 /skills 误匹配 /skills-extra。 */
function isWithin(root: string, target: string): boolean {
  return target === root || target.startsWith(`${root}${sep}`)
}

function decodeUtf8(bytes: Uint8Array): string | null {
  try {
    return STRICT_UTF8.decode(bytes)
  } catch {
    return null
  }
}

function isTextPath(path: string): boolean {
  return TEXT_EXTENSIONS.some((extension) => path.endsWith(extension))
}

function isReferencePath(path: string): boolean {
  return path.startsWith('references/') && isTextPath(path)
}

function positiveInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null
}

function compareNames(left: string, right: string): number {
  if (left === right) return 0
  return left < right ? -1 : 1
}

/** 三段数字版本按数值比较；契约保证磁盘目录名只有这种形态。 */
function compareVersions(left: string, right: string): number {
  const leftParts = left.split('.').map(Number)
  const rightParts = right.split('.').map(Number)
  for (let index = 0; index < 3; index += 1) {
    const difference = (leftParts[index] ?? 0) - (rightParts[index] ?? 0)
    if (difference !== 0) return difference
  }
  return 0
}

/** 清单未通过 schema 时仍可能带有限额字段；只采纳正整数，越界值夹到硬上限。 */
function effectiveLimits(manifest: unknown, overrides: DiskSkillFileLimits): EffectiveFileLimits {
  const root =
    typeof manifest === 'object' && manifest !== null && !Array.isArray(manifest)
      ? (manifest as Record<string, unknown>)
      : {}
  const declared =
    typeof root['limits'] === 'object' && root['limits'] !== null && !Array.isArray(root['limits'])
      ? (root['limits'] as Record<string, unknown>)
      : {}
  const declaredReference = positiveInteger(declared['maxReferenceBytes'])
  const declaredTotal = positiveInteger(declared['maxTotalBytes'])
  const maxTotalBytes = Math.min(overrides.maxTotalBytes, declaredTotal ?? MAX_DECLARED_BYTES)
  const maxFileBytes = Math.min(overrides.maxFileBytes, maxTotalBytes)
  return {
    maxFileBytes,
    maxReferenceBytes: Math.min(maxFileBytes, declaredReference ?? MAX_DECLARED_BYTES),
    maxTotalBytes
  }
}

function toSkillDto(row: SkillRow): SkillDto | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(row.manifest_json) as unknown
  } catch {
    return null
  }
  const manifest = skillManifestSchema.safeParse(parsed)
  if (!manifest.success) return null
  // 行与清单必须描述同一个版本；不一致的行无法确定该信任哪一侧，直接视为损坏。
  if (manifest.data.id !== row.id || manifest.data.version !== row.version) return null
  return {
    id: row.id,
    version: row.version,
    hash: row.hash,
    title: manifest.data.title,
    status: row.status,
    allowedTools: [...manifest.data.allowedTools],
    createdAt: row.created_at
  }
}

/**
 * 以 `<dataDir>/skills/<id>/<version>/` 为唯一布局的只读 Skill 来源。
 * 所有文件系统异常、符号链接、特殊文件与限额越界都按缺失返回 null，由加载器统一报
 * SKILL_INVALID；这样读取路径永远不会把宿主目录里的非声明内容带进上下文。
 * 清单 JSON 无法解析时同样返回 null；能解析但 schema 不合法的清单原样上交，
 * 让加载器给出 invalid_manifest，而不是由存储层重复实现清单校验。
 */
export function createDiskSkillStore(input: DiskSkillStoreInput): DiskSkillStore {
  const fileLimits: DiskSkillFileLimits = {
    ...DEFAULT_FILE_LIMITS,
    ...input.fileLimits
  }

  function skillsRootRealPath(): string | null {
    const skillsRoot = join(input.dataDir, 'skills')
    const stat = lstatOrNull(skillsRoot)
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return null
    try {
      return realpathSync(skillsRoot)
    } catch {
      return null
    }
  }

  /** id 与版本各自必须是普通目录；realpath 再确认最终目录没有落到 skills 根之外。 */
  function resolveVersionDir(ref: SkillRef): string | null {
    const root = skillsRootRealPath()
    if (!root) return null
    const idDir = join(root, ref.id)
    const idStat = lstatOrNull(idDir)
    if (!idStat || idStat.isSymbolicLink() || !idStat.isDirectory()) return null
    const versionDir = join(idDir, ref.version)
    const versionStat = lstatOrNull(versionDir)
    if (!versionStat || versionStat.isSymbolicLink() || !versionStat.isDirectory()) return null
    try {
      const real = realpathSync(versionDir)
      return isWithin(root, real) ? real : null
    } catch {
      return null
    }
  }

  function readManifestFile(versionDir: string): ManifestSource | null {
    const manifestPath = join(versionDir, 'manifest.json')
    const stat = lstatOrNull(manifestPath)
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null
    if (stat.size > fileLimits.maxManifestBytes) return null
    let bytes: Buffer
    try {
      bytes = readFileSync(manifestPath)
    } catch {
      return null
    }
    if (bytes.byteLength > fileLimits.maxManifestBytes) return null
    const text = decodeUtf8(new Uint8Array(bytes))
    if (text === null) return null
    try {
      return { manifest: JSON.parse(text) as unknown }
    } catch {
      return null
    }
  }

  function walkDirectory(
    directory: string,
    prefix: string,
    depth: number,
    limits: EffectiveFileLimits,
    state: WalkState
  ): SkillFile[] | null {
    let entries
    try {
      entries = readdirSync(directory, { withFileTypes: true })
    } catch {
      return null
    }
    entries.sort((left, right) => compareNames(left.name, right.name))
    const files: SkillFile[] = []
    for (const entry of entries) {
      state.entries += 1
      if (state.entries > fileLimits.maxEntries) return null
      const full = join(directory, entry.name)
      const stat = lstatOrNull(full)
      // lstat 不跟随链接：任何层级的符号链接都终止读取，而不是解析到 skills 根之外。
      if (!stat || stat.isSymbolicLink()) return null
      const relative = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`
      if (stat.isDirectory()) {
        if (depth + 1 > fileLimits.maxDepth) return null
        const nested = walkDirectory(full, relative, depth + 1, limits, state)
        if (!nested) return null
        files.push(...nested)
        continue
      }
      if (!stat.isFile()) return null
      if (relative === 'manifest.json') continue
      const perFileLimit = isReferencePath(relative) ? limits.maxReferenceBytes : limits.maxFileBytes
      if (stat.size > perFileLimit) return null
      let bytes: Buffer
      try {
        bytes = readFileSync(full)
      } catch {
        return null
      }
      if (bytes.byteLength > perFileLimit) return null
      state.totalBytes += bytes.byteLength
      if (state.totalBytes > limits.maxTotalBytes) return null
      if (isTextPath(relative)) {
        const text = decodeUtf8(new Uint8Array(bytes))
        if (text === null) return null
        files.push({ path: relative, text, bytes: null })
      } else {
        files.push({ path: relative, text: null, bytes: new Uint8Array(bytes) })
      }
    }
    return files
  }

  function readFiles(versionDir: string, manifest: unknown): SkillFile[] | null {
    const limits = effectiveLimits(manifest, fileLimits)
    return walkDirectory(versionDir, '', 0, limits, { entries: 0, totalBytes: 0 })
  }

  async function readManifest(ref: SkillRef): Promise<{ manifest: unknown; files: SkillFile[] } | null> {
    const parsed = skillRefSchema.safeParse(ref)
    if (!parsed.success) return null
    const versionDir = resolveVersionDir(parsed.data)
    if (!versionDir) return null
    const source = readManifestFile(versionDir)
    if (!source) return null
    const files = readFiles(versionDir, source.manifest)
    if (!files) return null
    return { manifest: source.manifest, files }
  }

  async function listVersions(id: string): Promise<string[]> {
    const parsedId = skillRefSchema.shape.id.safeParse(id)
    if (!parsedId.success) return []
    const root = skillsRootRealPath()
    if (!root) return []
    const idDir = join(root, parsedId.data)
    const idStat = lstatOrNull(idDir)
    if (!idStat || idStat.isSymbolicLink() || !idStat.isDirectory()) return []
    let entries
    try {
      entries = readdirSync(idDir, { withFileTypes: true })
    } catch {
      return []
    }
    const versions: string[] = []
    for (const entry of entries) {
      if (!skillRefSchema.shape.version.safeParse(entry.name).success) continue
      const stat = lstatOrNull(join(idDir, entry.name))
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) continue
      versions.push(entry.name)
    }
    return versions.sort(compareVersions)
  }

  function readRow(id: string, version: string): SkillRow | undefined {
    return input.db
      .prepare(
        "select * from agent_skills where id = ? and version = ? and lifecycle = 'active'"
      )
      .get(id, version) as SkillRow | undefined
  }

  async function getSkill(id: string, version: string): Promise<SkillDto | null> {
    if (!skillRefSchema.safeParse({ id, version }).success) return null
    const row = readRow(id, version)
    return row ? toSkillDto(row) : null
  }

  async function listSkills(): Promise<SkillDto[]> {
    const rows = input.db
      .prepare(
        "select * from agent_skills where lifecycle = 'active' order by created_at asc, id asc, version asc"
      )
      .all() as SkillRow[]
    const skills: SkillDto[] = []
    for (const row of rows) {
      const dto = toSkillDto(row)
      if (dto) skills.push(dto)
    }
    return skills
  }

  /**
   * 批准写入：insert 用调用方时间作为首次写入时间，冲突时覆盖内容与状态，
   * created_at 保留首次写入值。单条 upsert 自身原子，状态与 hash 不会出现一写一漏。
   */
  function writeActiveRow(row: {
    id: string
    version: string
    hash: string
    manifestJson: string
    createdAt: number
    approvalSource: 'manual' | 'auto_activation'
  }): void {
    input.db
      .prepare(
        `insert into agent_skills
           (id, version, hash, manifest_json, status, created_at, approved_at, approval_source)
         values (?, ?, ?, ?, 'active', ?, ?, ?)
         on conflict(id, version) do update set
           hash = excluded.hash,
           manifest_json = excluded.manifest_json,
           status = 'active',
           lifecycle = 'active',
           approved_at = excluded.approved_at,
           approval_source = excluded.approval_source`
      )
      .run(row.id, row.version, row.hash, row.manifestJson, row.createdAt, row.createdAt, row.approvalSource)
  }

  /**
   * 首次使用激活只插入不存在的行：已有行代表此前的批准或漂移记录，创建 run 无权覆盖。
   */
  function insertActiveRow(row: {
    id: string
    version: string
    hash: string
    manifestJson: string
    createdAt: number
  }): void {
    input.db
      .prepare(
        `insert into agent_skills
           (id, version, hash, manifest_json, status, created_at, approved_at, approval_source)
         values (?, ?, ?, ?, 'active', ?, ?, 'auto_activation')
         on conflict(id, version) do nothing`
      )
      .run(row.id, row.version, row.hash, row.manifestJson, row.createdAt, row.createdAt)
  }

  /**
   * 漂移标记使用单条条件 upsert：缺行时插入待重审；已有行只在“不是 active 且 hash 相同”
   * 时改写。这样并发批准与旧 run 的检测交错时，刚写入的 active 行不会被降级，
   * 检查与写入之间不存在可被另一个异步任务插入的窗口。
   */
  function writePendingRow(row: {
    id: string
    version: string
    hash: string
    manifestJson: string
    createdAt: number
  }): void {
    input.db
      .prepare(
        `insert into agent_skills
           (id, version, hash, manifest_json, status, created_at, approved_at, approval_source)
         values (?, ?, ?, ?, 'pending_reapproval', ?, null, null)
         on conflict(id, version) do update set
           hash = excluded.hash,
           manifest_json = excluded.manifest_json,
           status = excluded.status,
           approved_at = excluded.approved_at,
           approval_source = excluded.approval_source
         where not (agent_skills.status = 'active' and agent_skills.hash = excluded.hash)`
      )
      .run(row.id, row.version, row.hash, row.manifestJson, row.createdAt)
  }

  /**
   * 把一次磁盘读取得到的清单与文件交给加载器计算规范 hash。清单 JSON 与 hash 因此来自
   * 同一份快照，写入行的 hash 与 manifest_json 不会因二次读取而互相不匹配。
   * 返回的 reason 沿用加载器的稳定拒绝码，调用方据此区分“内容存在但不合法”。
   */
  async function loadPinned(
    ref: SkillRef,
    source: { manifest: unknown; files: SkillFile[] }
  ): Promise<
    { kind: 'loaded'; skill: LoadedSkill; manifest: SkillManifest } | { kind: 'invalid'; reason: string }
  > {
    const runtime = createSkillRuntime({
      store: {
        async readManifest() {
          return source
        },
        async listVersions() {
          return []
        }
      }
    })
    const loaded = await runtime.load([ref])
    const skill = loaded.skills[0]
    if (!skill || loaded.rejected.length > 0) {
      return { kind: 'invalid', reason: loaded.rejected[0]?.reason ?? 'skill_not_loaded' }
    }
    const manifest = skillManifestSchema.safeParse(source.manifest)
    if (!manifest.success) return { kind: 'invalid', reason: 'invalid_manifest' }
    return { kind: 'loaded', skill, manifest: manifest.data }
  }

  /** 审批账本读取：没有行即没有授权；行由批准、首次使用激活或漂移标记写入。 */
  async function readApproval(ref: SkillRef): Promise<SkillApprovalRecord | null> {
    const parsed = skillRefSchema.safeParse(ref)
    if (!parsed.success) return null
    const row = readRow(parsed.data.id, parsed.data.version)
    return row ? { hash: row.hash, status: row.status } : null
  }

  /**
   * 批准即把磁盘当前内容固定为可运行版本：单次快照算出规范 hash 后写入活动状态。
   * 版本目录不存在返回 null（未知资源）；目录存在但内容不可读或不合法按校验失败拒绝。
   * 重复批准只更新 hash 与清单，created_at 保留首次写入时间。
   */
  async function approveSkill(id: string, version: string, expectedHash?: string): Promise<SkillDto | null> {
    const parsed = skillRefSchema.safeParse({ id, version })
    if (!parsed.success) throw new AgentRuntimeError('SKILL_INVALID', { reason: 'invalid_ref' })
    if (!resolveVersionDir(parsed.data)) return null
    const source = await readManifest(parsed.data)
    if (!source) {
      throw new AgentRuntimeError('SKILL_INVALID', { skillId: id, version, reason: 'unreadable_skill' })
    }
    const pinned = await loadPinned(parsed.data, source)
    if (pinned.kind === 'invalid') {
      throw new AgentRuntimeError('SKILL_INVALID', { skillId: id, version, reason: pinned.reason })
    }
    if (expectedHash !== undefined && expectedHash !== pinned.skill.hash) {
      throw new AgentRuntimeError('SKILL_HASH_CHANGED', {
        skillId: id,
        version,
        expectedHash,
        actualHash: pinned.skill.hash
      })
    }
    writeActiveRow({
      id,
      version,
      hash: pinned.skill.hash,
      manifestJson: JSON.stringify(pinned.manifest),
      createdAt: input.clock.now(),
      approvalSource: 'manual'
    })
    return getSkill(id, version)
  }

  /**
   * 首次使用激活：只在磁盘当前内容与调用方刚加载的 hash 一致时写入活动行。
   * 写入是 insert-only：如果期间已有批准或漂移记录，保留现有行，不覆盖更可信的状态。
   * 再次读取期间内容又变化则不写入——不能把调用方没观察到的内容登记为已批准。
   */
  async function activate(ref: SkillRef, hash: string): Promise<void> {
    const parsed = skillRefSchema.safeParse(ref)
    if (!parsed.success || !/^[0-9a-f]{64}$/.test(hash)) return
    const source = await readManifest(parsed.data)
    if (!source) return
    const pinned = await loadPinned(parsed.data, source)
    if (pinned.kind === 'invalid' || pinned.skill.hash !== hash) return
    insertActiveRow({
      id: parsed.data.id,
      version: parsed.data.version,
      hash: pinned.skill.hash,
      manifestJson: JSON.stringify(pinned.manifest),
      createdAt: input.clock.now()
    })
  }

  /**
   * 记录内容已变化的 Skill：状态转为待重审，并保存变化后的规范 hash。
   * 条件写入只允许 pending→pending 与 active(不同 hash)→pending；active 且 hash 相同
   * （例如刚批准过）时保持原状，旧 run 的漂移检测不会把新批准降级。
   * 内容无法读取、清单不合法或与调用方观察不一致时保持原记录，由后续加载重新判定。
   */
  async function markPending(id: string, version: string, hash: string): Promise<void> {
    const parsed = skillRefSchema.safeParse({ id, version })
    if (!parsed.success || !/^[0-9a-f]{64}$/.test(hash)) return
    const source = await readManifest(parsed.data)
    if (!source) return
    const pinned = await loadPinned(parsed.data, source)
    if (pinned.kind === 'invalid' || pinned.skill.hash !== hash) return
    writePendingRow({
      id,
      version,
      hash,
      manifestJson: JSON.stringify(pinned.manifest),
      createdAt: input.clock.now()
    })
  }

  return {
    readManifest,
    listVersions,
    listSkills,
    getSkill,
    readApproval,
    approveSkill,
    activate,
    markPending
  }
}
