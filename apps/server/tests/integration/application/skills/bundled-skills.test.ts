import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AgentRuntimeError,
  createSkillRuntime,
  type SkillFile,
  type SkillStore
} from '@agent2live/agent-runtime'
import { skillManifestSchema } from '@agent2live/contracts'
import { installBundledSkills } from '../../../../src/application/skills/bundled'
import { createDiskSkillStore } from '../../../../src/application/skills/store'
import { loadConfig } from '../../../../src/app/config'
import { openDatabase } from '../../../../src/platform/db/client'
import { migrate } from '../../../../src/platform/db/migrate'
import {
  LAYER_OPTIMIZE_TOOL_IDS,
  LIVE2D_LAYER_AGENT_SKILL_ID,
  LIVE2D_LAYER_AGENT_SKILL_VERSION,
  live2dLayerOptimizeDefinition
} from '../../../../src/domains/live2d'

const migrations = fileURLToPath(new URL('../../../../migrations', import.meta.url))
const repoSkillsDir = fileURLToPath(new URL('../../../../../../skills', import.meta.url))
const repoSkillDir = join(repoSkillsDir, LIVE2D_LAYER_AGENT_SKILL_ID)

const cleanups: Array<() => void> = []

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function diskStore(dataDir: string): ReturnType<typeof createDiskSkillStore> {
  const db = openDatabase(join(dataDir, 'app.sqlite'))
  migrate(db, migrations)
  cleanups.push(() => db.close())
  let counter = 0
  return createDiskSkillStore({
    dataDir,
    db,
    clock: { now: () => 1_700_000_000_000 },
    ids: { next: (kind) => `${kind}_${++counter}` }
  })
}

function installedDir(dataDir: string, id = 'test-skill', version = '1.0.0'): string {
  return join(dataDir, 'skills', id, version)
}

interface SourceSkillOptions {
  id?: string
  version?: string
  manifest?: unknown
  instruction?: string | null
  reference?: string | null
  extraFiles?: Record<string, string>
}

function manifestOf(options: SourceSkillOptions = {}): Record<string, unknown> {
  return {
    schemaVersion: 'skill-manifest/1',
    id: options.id ?? 'test-skill',
    version: options.version ?? '1.0.0',
    title: '测试图层技能',
    instructions: 'instructions.md',
    references: ['references/notes.md'],
    resources: [],
    allowedTools: ['document.read', 'sandbox.execute_script'],
    limits: { maxReferenceBytes: 1024, maxTotalBytes: 4096 }
  }
}

function writeSourceSkill(root: string, options: SourceSkillOptions = {}): string {
  const id = options.id ?? 'test-skill'
  const dir = join(root, id)
  mkdirSync(join(dir, 'references'), { recursive: true })
  const manifest = options.manifest ?? manifestOf(options)
  writeFileSync(
    join(dir, 'manifest.json'),
    typeof manifest === 'string' ? manifest : JSON.stringify(manifest)
  )
  if (options.instruction !== null) {
    writeFileSync(join(dir, 'instructions.md'), options.instruction ?? '# 测试技能\n')
  }
  if (options.reference !== null) {
    writeFileSync(join(dir, 'references', 'notes.md'), options.reference ?? 'notes')
  }
  for (const [path, content] of Object.entries(options.extraFiles ?? {})) {
    mkdirSync(join(dir, path, '..'), { recursive: true })
    writeFileSync(join(dir, path), content)
  }
  return dir
}

function startSkill(
  dataDir: string,
  id = LIVE2D_LAYER_AGENT_SKILL_ID,
  version = LIVE2D_LAYER_AGENT_SKILL_VERSION
): {
  store: SkillStore
  runtime: ReturnType<typeof createSkillRuntime>
  ref: { id: string; version: string }
} {
  const store = diskStore(dataDir)
  return {
    store,
    runtime: createSkillRuntime({ store }),
    ref: { id, version }
  }
}

/** 安装失败必须以运行时错误码上报，启动流程才能把失败保持为 SKILL_INVALID。 */
async function installError(operation: Promise<void>): Promise<AgentRuntimeError> {
  try {
    await operation
  } catch (error) {
    if (error instanceof AgentRuntimeError) return error
    throw error
  }
  throw new Error('bundled installer did not reject')
}

function expectSkillInvalid(error: AgentRuntimeError): void {
  expect(error.code).toBe('SKILL_INVALID')
}

describe('bundled skill installer', () => {
  it('installs the repository layer skill with only its declared files and loads it for the layer optimizer', async () => {
    const dataDir = tempDir('bundled-skills-')
    await installBundledSkills({ sourceDir: repoSkillsDir, dataDir })

    const target = join(dataDir, 'skills', LIVE2D_LAYER_AGENT_SKILL_ID, LIVE2D_LAYER_AGENT_SKILL_VERSION)
    expect(existsSync(join(target, 'manifest.json'))).toBe(true)
    expect(existsSync(join(target, 'instructions.md'))).toBe(true)
    expect(existsSync(join(target, 'SKILL.md'))).toBe(false)
    expect(existsSync(join(target, 'references', 'workflow-contract.md'))).toBe(true)
    expect(existsSync(join(target, 'references', 'patch-schema.md'))).toBe(true)
    expect(existsSync(join(target, 'agents', 'openai.yaml'))).toBe(false)
    expect(readdirSync(target).sort()).toEqual(['instructions.md', 'manifest.json', 'references'])

    const manifest = skillManifestSchema.parse(
      JSON.parse(readFileSync(join(target, 'manifest.json'), 'utf8')) as unknown
    )
    expect(manifest.id).toBe(LIVE2D_LAYER_AGENT_SKILL_ID)
    expect(manifest.version).toBe(LIVE2D_LAYER_AGENT_SKILL_VERSION)
    expect(manifest.allowedTools).toEqual([...LAYER_OPTIMIZE_TOOL_IDS])
    expect(manifest.references).toEqual(['references/workflow-contract.md', 'references/patch-schema.md'])

    // 契约必须描述当前单文档历史与宿主算子路径，不能再引导生成新的不可变图层版本。
    const contract = readFileSync(join(target, 'references', 'workflow-contract.md'), 'utf8')
    expect(contract).toContain('layer.intersect_mask')
    expect(contract).toContain('undo/redo')
    expect(contract).not.toContain('创建新的不可变图层版本')

    const { runtime, ref } = startSkill(dataDir)
    const loaded = await runtime.load([ref])
    expect(loaded.rejected).toEqual([])
    expect(loaded.skills).toHaveLength(1)
    const skill = loaded.skills[0]!
    expect(skill.instructions).toBe(readFileSync(join(repoSkillDir, 'SKILL.md'), 'utf8'))
    expect(new Set(skill.allowedTools)).toEqual(new Set(live2dLayerOptimizeDefinition.allowedTools))
    expect(runtime.skillToolsAllowed(live2dLayerOptimizeDefinition, skill)).toBe(true)
    expect(() => runtime.assertSkillToolsAllowed(live2dLayerOptimizeDefinition, loaded.skills)).not.toThrow()
  })

  it('materializes the bundled version before the layer optimizer validates a run', async () => {
    const dataDir = tempDir('bundled-startup-')
    const config = loadConfig({
      AGENT2LIVE_DATA_DIR: dataDir,
      AGENT2LIVE_BUNDLED_SKILLS_DIR: repoSkillsDir,
      AGENT2LIVE_TOKEN: 'test-token'
    })
    expect(config.bundledSkillsDir).toBe(repoSkillsDir)

    const before = startSkill(dataDir)
    const rejectedBefore = await before.runtime.load(live2dLayerOptimizeDefinition.skills ?? [])
    expect(rejectedBefore.skills).toEqual([])
    expect(rejectedBefore.rejected[0]?.reason).toBe('SKILL_INVALID')

    await installBundledSkills({ sourceDir: config.bundledSkillsDir!, dataDir: config.dataDir })

    const after = startSkill(dataDir)
    const loadedAfter = await after.runtime.load(live2dLayerOptimizeDefinition.skills ?? [])
    expect(loadedAfter.rejected).toEqual([])
    expect(() =>
      after.runtime.assertSkillToolsAllowed(live2dLayerOptimizeDefinition, loadedAfter.skills)
    ).not.toThrow()
  })

  it('rejects a manifest that does not satisfy skill-manifest/1', async () => {
    const sourceDir = tempDir('bundled-source-')
    const dataDir = tempDir('bundled-invalid-')
    writeSourceSkill(sourceDir, {
      manifest: { ...manifestOf(), schemaVersion: 'skill-manifest/2' }
    })

    expectSkillInvalid(await installError(installBundledSkills({ sourceDir, dataDir })))
    expect(existsSync(installedDir(dataDir))).toBe(false)
  })

  it('rejects manifest declarations that escape the declared reference paths', async () => {
    const sourceDir = tempDir('bundled-source-')
    const dataDir = tempDir('bundled-traversal-')
    writeSourceSkill(sourceDir, {
      manifest: { ...manifestOf(), references: ['references/../../outside.md'] }
    })

    expectSkillInvalid(await installError(installBundledSkills({ sourceDir, dataDir })))
    expect(existsSync(installedDir(dataDir))).toBe(false)
  })

  it('copies only declared files and ignores extra source content', async () => {
    const sourceDir = tempDir('bundled-source-')
    const dataDir = tempDir('bundled-extra-')
    writeSourceSkill(sourceDir, {
      extraFiles: {
        'agents/openai.yaml': 'interface: {}',
        'references/unused.md': 'unused',
        'resources/unused.png': 'png'
      }
    })

    await installBundledSkills({ sourceDir, dataDir })

    const target = installedDir(dataDir)
    expect(existsSync(join(target, 'instructions.md'))).toBe(true)
    expect(existsSync(join(target, 'references', 'notes.md'))).toBe(true)
    expect(existsSync(join(target, 'agents', 'openai.yaml'))).toBe(false)
    expect(existsSync(join(target, 'references', 'unused.md'))).toBe(false)
    expect(existsSync(join(target, 'resources'))).toBe(false)
  })

  it('rejects symlinked declared files and symlinked skill directories', async () => {
    const sourceDir = tempDir('bundled-source-')
    const dataDir = tempDir('bundled-symlink-')
    const outside = tempDir('bundled-outside-')
    writeFileSync(join(outside, 'secret.md'), 'secret')
    const skillDir = writeSourceSkill(sourceDir)
    rmSync(join(skillDir, 'references', 'notes.md'))
    symlinkSync(join(outside, 'secret.md'), join(skillDir, 'references', 'notes.md'))

    expectSkillInvalid(await installError(installBundledSkills({ sourceDir, dataDir })))
    expect(existsSync(installedDir(dataDir))).toBe(false)
  })

  it('rejects a skill directory that is itself a symlink', async () => {
    const sourceDir = tempDir('bundled-source-')
    const dataDir = tempDir('bundled-symlink-dir-')
    const outside = tempDir('bundled-outside-')
    const linkedTarget = writeSourceSkill(outside)
    symlinkSync(linkedTarget, join(sourceDir, 'test-skill'))

    expectSkillInvalid(await installError(installBundledSkills({ sourceDir, dataDir })))
    expect(existsSync(join(dataDir, 'skills', 'test-skill'))).toBe(false)
  })

  it('is a no-op when the installed content already matches the bundled version', async () => {
    const sourceDir = tempDir('bundled-source-')
    const dataDir = tempDir('bundled-idempotent-')
    writeSourceSkill(sourceDir)

    await installBundledSkills({ sourceDir, dataDir })
    const target = installedDir(dataDir)
    const firstInode = statSync(target).ino
    const firstManifest = readFileSync(join(target, 'manifest.json'), 'utf8')

    await installBundledSkills({ sourceDir, dataDir })

    expect(statSync(target).ino).toBe(firstInode)
    expect(readFileSync(join(target, 'manifest.json'), 'utf8')).toBe(firstManifest)
  })

  it('preserves differing user-owned content instead of overwriting it', async () => {
    const sourceDir = tempDir('bundled-source-')
    const dataDir = tempDir('bundled-user-content-')
    writeSourceSkill(sourceDir)
    await installBundledSkills({ sourceDir, dataDir })

    const target = installedDir(dataDir)
    const userInstructions = '# 用户自定义\n不要覆盖。\n'
    writeFileSync(join(target, 'instructions.md'), userInstructions)
    const userInode = statSync(target).ino

    await installBundledSkills({ sourceDir, dataDir })

    expect(statSync(target).ino).toBe(userInode)
    expect(readFileSync(join(target, 'instructions.md'), 'utf8')).toBe(userInstructions)
    expect(existsSync(join(target, 'references', 'notes.md'))).toBe(true)
  })

  it('fails when the bundled source directory is missing', async () => {
    const dataDir = tempDir('bundled-missing-source-')
    expectSkillInvalid(
      await installError(installBundledSkills({ sourceDir: join(dataDir, 'absent'), dataDir }))
    )
  })

  it('installs text files as strict UTF-8 and copies binary resources declared by the manifest', async () => {
    const sourceDir = tempDir('bundled-source-')
    const dataDir = tempDir('bundled-binary-')
    const skillDir = writeSourceSkill(sourceDir, {
      manifest: {
        ...manifestOf(),
        references: [],
        resources: ['resources/palette.png']
      }
    })
    mkdirSync(join(skillDir, 'resources'), { recursive: true })
    writeFileSync(join(skillDir, 'resources', 'palette.png'), new Uint8Array([0x89, 0x50, 0x4e, 0x47]))

    await installBundledSkills({ sourceDir, dataDir })

    const target = installedDir(dataDir)
    expect(readFileSync(join(target, 'resources', 'palette.png'))).toEqual(
      Buffer.from([0x89, 0x50, 0x4e, 0x47])
    )
    const { runtime, ref } = startSkill(dataDir, 'test-skill', '1.0.0')
    const loaded = await runtime.load([ref])
    expect(loaded.rejected).toEqual([])
    expect(loaded.skills[0]?.instructions).toBe('# 测试技能\n')
  })
})

describe('installed skill files', () => {
  it('keeps declared instructions addressable as the only text entry', async () => {
    const dataDir = tempDir('bundled-input-')
    await installBundledSkills({ sourceDir: repoSkillsDir, dataDir })
    const files = readdirSync(
      join(dataDir, 'skills', LIVE2D_LAYER_AGENT_SKILL_ID, LIVE2D_LAYER_AGENT_SKILL_VERSION)
    )
    expect(files).not.toContain('SKILL.md')
    const store = diskStore(dataDir)
    const source = await store.readManifest({
      id: LIVE2D_LAYER_AGENT_SKILL_ID,
      version: LIVE2D_LAYER_AGENT_SKILL_VERSION
    })
    expect(source).not.toBeNull()
    const types = source!.files.map((file: SkillFile) => [file.path, file.text === null])
    expect(types).toContainEqual(['instructions.md', false])
    expect(types).toContainEqual(['references/workflow-contract.md', false])
    expect(types).toContainEqual(['references/patch-schema.md', false])
  })
})
