import { hashCanonical, sha256Hex, skillManifestSchema, skillRefSchema } from '@agent2live/contracts'
import { AgentRuntimeError } from '../agent/errors'
import { type ContextSection } from '../context/types'
import { type NonPipelineAgentDefinition } from '../agent/definitions'
import type {
  IgnoredSkillFiles,
  LoadedSkill,
  SkillFile,
  SkillLoadResult,
  SkillRef,
  SkillRejection,
  SkillRejectionReason,
  SkillStore
} from './types'

const utf8Encoder = new TextEncoder()

/**
 * 指令正文的宿主硬上限：清单的 maxTotalBytes 可以放宽到 MB 级，但指令会进入每一步上下文，
 * 必须在加载阶段单独封顶，避免单个 Skill 用大段正文挤占预算。
 */
const MAX_INSTRUCTIONS_BYTES = 262_144

/** 工具名按命名空间保留给宿主：Skill 声明这些前缀意味着它想扩大权限，只能整体拒绝。 */
const FORBIDDEN_TOOL_PREFIXES = ['system.', 'admin.'] as const

/** 渐进披露的元工具由 Harness 注入：定义白名单授权即可，不应由每个 Skill 重复声明。 */
const SKILL_META_TOOLS: ReadonlySet<string> = new Set(['skill.read_instructions', 'skill.read_reference'])

/** 可执行文件绝不进入上下文；清单正则已挡掉声明，这里再拦存储返回的未声明文件。 */
const EXECUTABLE_EXTENSIONS = new Set([
  '.bat',
  '.cjs',
  '.cmd',
  '.com',
  '.cts',
  '.dylib',
  '.exe',
  '.fish',
  '.js',
  '.jsx',
  '.lua',
  '.mjs',
  '.mts',
  '.php',
  '.pl',
  '.ps1',
  '.py',
  '.rb',
  '.sh',
  '.so',
  '.ts',
  '.tsx',
  '.wasm',
  '.zsh'
])

export interface SkillRuntime {
  load(refs: readonly SkillRef[]): Promise<SkillLoadResult>
  effectiveTools(definition: NonPipelineAgentDefinition, skills: readonly LoadedSkill[]): string[]
  skillToolsAllowed(definition: NonPipelineAgentDefinition, skill: LoadedSkill): boolean
  assertSkillToolsAllowed(definition: NonPipelineAgentDefinition, skills: readonly LoadedSkill[]): void
  contributeSections(skills: readonly LoadedSkill[]): ContextSection[]
  readInstructions(skill: LoadedSkill): Promise<string>
  readReference(skill: LoadedSkill, path: string): Promise<string>
}

export interface SkillRuntimeOptions {
  store: SkillStore
}

/** 运行时内部保留的可读文件：只有声明过的参考有正文，资源不可读。 */
interface LoadedSkillRecord {
  references: Map<string, string>
}

type ValidationResult =
  | { kind: 'loaded'; skill: LoadedSkill; ignored: string[]; record: LoadedSkillRecord }
  | { kind: 'rejected'; rejection: SkillRejection }

function rejection(ref: SkillRef, reason: SkillRejectionReason, detail?: string): ValidationResult {
  return {
    kind: 'rejected',
    rejection: detail === undefined ? { ref, reason } : { ref, reason, detail }
  }
}

/** 存储可能返回声明外路径；绝对路径、反斜杠与 .. 段在参与匹配前即拒绝。 */
function isSafeRelativePath(path: string): boolean {
  if (path.length === 0 || path.startsWith('/') || path.includes('\\') || path.includes('\0')) {
    return false
  }
  return path.split('/').every((segment) => segment.length > 0 && segment !== '.' && segment !== '..')
}

function hasExecutableExtension(path: string): boolean {
  const name = path.slice(path.lastIndexOf('/') + 1)
  const dot = name.lastIndexOf('.')
  return dot > 0 && EXECUTABLE_EXTENSIONS.has(name.slice(dot).toLowerCase())
}

/** 孤立代理项无法编码成 UTF-8，TextEncoder 会静默替换成 U+FFFD，因此必须单独判定。 */
function isWellFormedText(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false
    }
  }
  return true
}

/** id、版本与 hash 的组合在单次加载中唯一；读取时据此找回不可变快照。 */
function skillKey(skill: Pick<LoadedSkill, 'id' | 'version' | 'hash'>): string {
  return `${skill.id}@${skill.version}#${skill.hash}`
}

function comparePaths(left: string, right: string): number {
  if (left === right) return 0
  return left < right ? -1 : 1
}

function indexSkillFiles(ref: SkillRef, sourceFiles: readonly SkillFile[]) {
  const files = new Map<string, SkillFile>()
  for (const file of sourceFiles) {
    if (!isSafeRelativePath(file.path)) {
      return rejection(ref, 'SKILL_INVALID', `unsafe_path:${file.path}`)
    }
    if (files.has(file.path)) {
      return rejection(ref, 'SKILL_INVALID', `duplicate_file:${file.path}`)
    }
    // 脚本只作为知识文本存在，任何可执行文件都不进入快照，也不参与后续读取。
    if (file.path.startsWith('scripts/') || hasExecutableExtension(file.path)) {
      return rejection(ref, 'SKILL_INVALID', `script_file:${file.path}`)
    }
    files.set(file.path, file)
  }
  return files
}

async function loadSkillFiles(store: SkillStore, ref: SkillRef): Promise<ValidationResult> {
  const parsedRef = skillRefSchema.safeParse(ref)
  if (!parsedRef.success) return rejection(ref, 'SKILL_INVALID', 'invalid_ref')

  const source = await store.readManifest(parsedRef.data)
  if (!source) return rejection(ref, 'SKILL_INVALID', 'missing_skill')

  const parsedManifest = skillManifestSchema.safeParse(source.manifest)
  if (!parsedManifest.success) return rejection(ref, 'SKILL_INVALID', 'invalid_manifest')
  const declared = parsedManifest.data
  if (declared.id !== ref.id || declared.version !== ref.version) {
    return rejection(ref, 'SKILL_INVALID', 'ref_mismatch')
  }

  const forbiddenTool = declared.allowedTools.find((tool) =>
    FORBIDDEN_TOOL_PREFIXES.some((prefix) => tool.startsWith(prefix))
  )
  if (forbiddenTool !== undefined) {
    return rejection(ref, 'SKILL_TOOL_NOT_ALLOWED', forbiddenTool)
  }

  const files = indexSkillFiles(ref, source.files)
  if (!(files instanceof Map)) return files

  const declaredPaths = [declared.instructions, ...declared.references, ...declared.resources]
  if (new Set(declaredPaths).size !== declaredPaths.length) {
    return rejection(ref, 'SKILL_INVALID', 'duplicate_declaration')
  }

  const resolved = new Map<string, { bytes: Uint8Array; sha256: string }>()

  const instructionFile = files.get(declared.instructions)
  if (!instructionFile) return rejection(ref, 'SKILL_INVALID', `missing_file:${declared.instructions}`)
  if (instructionFile.text === null) return rejection(ref, 'SKILL_INVALID', 'instructions_not_text')
  if (!isWellFormedText(instructionFile.text)) {
    return rejection(ref, 'SKILL_INVALID', 'instructions_not_utf8')
  }
  const instructionBytes = utf8Encoder.encode(instructionFile.text)
  if (instructionBytes.byteLength > MAX_INSTRUCTIONS_BYTES) {
    return rejection(ref, 'SKILL_INVALID', 'instructions_too_large')
  }
  resolved.set(declared.instructions, {
    bytes: instructionBytes,
    sha256: sha256Hex(instructionBytes)
  })

  const referenceTexts = new Map<string, string>()
  for (const path of declared.references) {
    const file = files.get(path)
    if (!file) return rejection(ref, 'SKILL_INVALID', `missing_file:${path}`)
    if (file.text === null) return rejection(ref, 'SKILL_INVALID', `reference_not_text:${path}`)
    if (!isWellFormedText(file.text)) {
      return rejection(ref, 'SKILL_INVALID', `reference_not_utf8:${path}`)
    }
    const bytes = utf8Encoder.encode(file.text)
    if (bytes.byteLength > declared.limits.maxReferenceBytes) {
      return rejection(ref, 'SKILL_BUDGET_EXCEEDED', `reference_too_large:${path}`)
    }
    resolved.set(path, { bytes, sha256: sha256Hex(bytes) })
    referenceTexts.set(path, file.text)
  }

  // 资源只校验存在与二进制形态，不进入指令上下文，也不允许经 readReference 读取。
  for (const path of declared.resources) {
    const file = files.get(path)
    if (!file) return rejection(ref, 'SKILL_INVALID', `missing_file:${path}`)
    if (file.bytes === null) return rejection(ref, 'SKILL_INVALID', `resource_not_binary:${path}`)
    resolved.set(path, { bytes: file.bytes, sha256: sha256Hex(file.bytes) })
  }

  const totalBytes = [...resolved.values()].reduce((sum, file) => sum + file.bytes.byteLength, 0)
  if (totalBytes > declared.limits.maxTotalBytes) {
    return rejection(ref, 'SKILL_BUDGET_EXCEEDED', 'total_too_large')
  }

  const hash = hashCanonical({
    manifest: declared,
    files: [...resolved.entries()]
      .map(([path, file]) => ({ path, sha256: file.sha256 }))
      .sort((left, right) => comparePaths(left.path, right.path))
  })

  const declaredSet = new Set(declaredPaths)
  const ignored = [...files.keys()].filter((path) => !declaredSet.has(path)).sort(comparePaths)

  return {
    kind: 'loaded',
    ignored,
    record: { references: referenceTexts },
    skill: {
      id: declared.id,
      version: declared.version,
      hash,
      title: declared.title,
      description: declared.description ?? declared.title,
      invocation: declared.invocation ?? { model: true, user: true },
      instructions: instructionFile.text,
      references: [...declared.references],
      allowedTools: [...declared.allowedTools],
      status: 'active',
      limits: {
        maxReferenceBytes: declared.limits.maxReferenceBytes,
        maxTotalBytes: declared.limits.maxTotalBytes
      }
    }
  }
}

/**
 * Skill 必须至少贡献一个定义允许的工具。纯提示词定义绑定带工具声明的 Skill 时，
 * Skill 的工具会被交集全部裁掉，此处直接判定为无运行资格。
 */
function skillToolsAllowed(definition: NonPipelineAgentDefinition, skill: LoadedSkill): boolean {
  if (definition.allowedTools.length === 0) return skill.allowedTools.length === 0
  const allowed = new Set(definition.allowedTools)
  return skill.allowedTools.some((tool) => allowed.has(tool))
}

/**
 * 声明超出定义的 Skill 能力会被交集裁掉；逐项检查之外还验证多个 Skill 的共同授权，
 * 让“每个都有交集但彼此没有交集”的组合在加载期失败，而不是运行期才报空工具集。
 */
function assertSkillToolsAllowed(
  definition: NonPipelineAgentDefinition,
  skills: readonly LoadedSkill[]
): void {
  for (const skill of skills) {
    if (!skillToolsAllowed(definition, skill)) {
      throw new AgentRuntimeError('SKILL_TOOL_SET_EMPTY', {
        skillId: skill.id,
        skillVersion: skill.version
      })
    }
  }
  if (definition.allowedTools.length > 0 && effectiveTools(definition, skills).length === 0) {
    throw new AgentRuntimeError('SKILL_TOOL_SET_EMPTY', {
      skills: skills.map((skill) => `${skill.id}@${skill.version}`)
    })
  }
}

/**
 * Skill 只能收窄定义白名单；多个 Skill 同时生效时取共同授权。
 * 渐进披露的元工具由 Harness 注入并按定义白名单放行，不要求每个 Skill 重复声明。
 */
function effectiveTools(definition: NonPipelineAgentDefinition, skills: readonly LoadedSkill[]): string[] {
  const active = skills.filter((skill) => skill.status === 'active')
  if (active.length === 0) return [...definition.allowedTools]
  return definition.allowedTools.filter(
    (tool) => SKILL_META_TOOLS.has(tool) || active.every((skill) => skill.allowedTools.includes(tool))
  )
}

/** 加载即校验并冻结快照；返回的 LoadedSkill 只是视图，可读正文留在运行时内部。 */
export function createSkillRuntime(options: SkillRuntimeOptions): SkillRuntime {
  const records = new Map<string, LoadedSkillRecord>()

  async function load(refs: readonly SkillRef[]): Promise<SkillLoadResult> {
    const skills: LoadedSkill[] = []
    const rejected: SkillRejection[] = []
    const ignored: IgnoredSkillFiles[] = []
    const seenIds = new Set<string>()

    for (const ref of refs) {
      // 同一 id 只允许一个版本参与一次运行，否则同名知识会互相覆盖。
      if (seenIds.has(ref.id)) {
        rejected.push({ ref, reason: 'SKILL_INVALID', detail: 'duplicate_skill' })
        continue
      }
      seenIds.add(ref.id)

      const result = await loadSkillFiles(options.store, ref)
      if (result.kind === 'rejected') {
        rejected.push(result.rejection)
        continue
      }
      records.set(skillKey(result.skill), result.record)
      skills.push(result.skill)
      if (result.ignored.length > 0) {
        ignored.push({
          ref: { id: result.skill.id, version: result.skill.version },
          paths: result.ignored
        })
      }
    }

    return { skills, rejected, ignored }
  }

  function contributeSections(skills: readonly LoadedSkill[]): ContextSection[] {
    return skills
      .filter((skill) => skill.status === 'active' && skill.invocation?.model !== false)
      .map(
        (skill): ContextSection => ({
          id: `skill:${skill.id}@${skill.version}`,
          kind: 'summary',
          text: [
            `# ${skill.title}`,
            skill.description,
            '使用 skill.read_instructions 读取指令正文。',
            `可用参考：${skill.references.length > 0 ? skill.references.join(', ') : '(none)'}`
          ].join('\n\n')
        })
      )
  }

  async function readInstructions(skill: LoadedSkill): Promise<string> {
    const record = records.get(skillKey(skill))
    if (!record) {
      throw new AgentRuntimeError('SKILL_INVALID', { detail: 'skill_not_loaded', skillId: skill.id })
    }
    return skill.instructions
  }

  async function readReference(skill: LoadedSkill, path: string): Promise<string> {
    const record = records.get(skillKey(skill))
    if (!record) {
      throw new AgentRuntimeError('SKILL_INVALID', { detail: 'skill_not_loaded', path })
    }
    const text = record.references.get(path)
    if (text === undefined) {
      throw new AgentRuntimeError('SKILL_INVALID', { detail: 'reference_not_declared', path })
    }
    // 正文在加载时已按当时限额校验；这里按调用方持有的限额复核，调低只会更严格。
    const byteLength = utf8Encoder.encode(text).byteLength
    if (byteLength > skill.limits.maxReferenceBytes) {
      throw new AgentRuntimeError('SKILL_BUDGET_EXCEEDED', {
        path,
        bytes: byteLength,
        limit: skill.limits.maxReferenceBytes
      })
    }
    return text
  }

  return {
    load,
    effectiveTools,
    skillToolsAllowed,
    assertSkillToolsAllowed,
    contributeSections,
    readInstructions,
    readReference
  }
}
