import { describe, expect, it } from 'vitest'
import { hashCanonical, sha256Hex } from '@agent2live/contracts'
import { z } from 'zod'
import type { AgentDefinition } from '../contracts'
import { createSkillRuntime } from './runtime'
import type { LoadedSkill, SkillFile, SkillRef, SkillStore } from './types'

const instructions = '# 图层助手\n按角色判断图层归属。'

const manifest = {
  schemaVersion: 'skill-manifest/1',
  id: 'layer-helper',
  version: '1.0.0',
  title: '图层助手',
  description: '判断图层角色并保护锁定图层。',
  instructions: 'instructions.md',
  references: ['references/roles.md'],
  resources: [],
  allowedTools: ['layer.read'],
  limits: { maxReferenceBytes: 1024, maxTotalBytes: 4096 }
}

const paletteManifest = {
  ...manifest,
  id: 'color-helper',
  version: '2.1.0',
  title: '配色助手',
  description: '保持主色与明暗关系一致。',
  allowedTools: ['palette.read']
}

const ref: SkillRef = { id: 'layer-helper', version: '1.0.0' }

const definition: AgentDefinition = {
  id: 'test',
  version: '1.0.0',
  executionMode: 'model',
  systemPolicy: '',
  allowedTools: ['layer.read', 'layer.preview'],
  outputSchema: z.object({}),
  proposalSchema: 'test-proposal/1',
  ambiguityPolicy: 'fail_with_questions',
  projection: null,
  limits: { maxSteps: 1, maxWallTimeMs: 1000, maxToolCalls: 1 }
}

const encoder = new TextEncoder()

type StoreFileInput = { path: string; text?: string | null; bytes?: Uint8Array | null }

interface StoreOverrides {
  manifest?: unknown
  missing?: boolean
  versions?: string[]
}

interface StoreEntry {
  manifest: unknown
  files: StoreFileInput[]
}

const validFiles: StoreFileInput[] = [
  { path: 'instructions.md', text: instructions },
  { path: 'references/roles.md', text: 'roles' }
]

function toSkillFile(file: StoreFileInput): SkillFile {
  return { path: file.path, text: file.text ?? null, bytes: file.bytes ?? null }
}

function storeOf(files: StoreFileInput[], overrides: StoreOverrides = {}): SkillStore {
  return {
    async readManifest() {
      if (overrides.missing === true) return null
      return { manifest: overrides.manifest ?? manifest, files: files.map(toSkillFile) }
    },
    async listVersions() {
      return overrides.versions ?? ['1.0.0']
    }
  }
}

function storeByRef(entries: Record<string, StoreEntry>): SkillStore {
  return {
    async readManifest(requested) {
      const entry = entries[`${requested.id}@${requested.version}`]
      if (!entry) return null
      return { manifest: entry.manifest, files: entry.files.map(toSkillFile) }
    },
    async listVersions(id) {
      return Object.keys(entries)
        .filter((key) => key.startsWith(`${id}@`))
        .map((key) => key.slice(id.length + 1))
    }
  }
}

function expectedHash(sourceManifest: unknown, files: Array<{ path: string; bytes: Uint8Array }>): string {
  return hashCanonical({
    manifest: sourceManifest,
    files: [...files]
      .sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
      .map((file) => ({ path: file.path, sha256: sha256Hex(file.bytes) }))
  })
}

const declaredFileBytes = [
  { path: 'instructions.md', bytes: encoder.encode(instructions) },
  { path: 'references/roles.md', bytes: encoder.encode('roles') }
]

describe('SkillRuntime', () => {
  it('loads a valid skill with a stable hash', async () => {
    const runtime = createSkillRuntime({ store: storeOf(validFiles) })
    const loaded = await runtime.load([ref])
    expect(loaded.rejected).toEqual([])
    expect(loaded.skills).toHaveLength(1)
    const skill = loaded.skills[0]!
    expect(skill.hash).toMatch(/^[0-9a-f]{64}$/)
    expect(skill).toMatchObject({
      id: 'layer-helper',
      version: '1.0.0',
      title: '图层助手',
      status: 'active',
      references: ['references/roles.md'],
      allowedTools: ['layer.read'],
      limits: { maxReferenceBytes: 1024, maxTotalBytes: 4096 }
    })
    expect(skill.instructions).toContain('图层助手')
    expect(skill.hash).toBe(expectedHash(manifest, declaredFileBytes))
    expect(loaded.ignored).toEqual([])
  })

  it('derives the same hash for identical bytes and a different hash for any change', async () => {
    const baseline = await createSkillRuntime({ store: storeOf(validFiles) }).load([ref])
    const repeated = await createSkillRuntime({ store: storeOf(validFiles) }).load([ref])
    const changedReference = await createSkillRuntime({
      store: storeOf([
        { path: 'instructions.md', text: instructions },
        { path: 'references/roles.md', text: 'roles!' }
      ])
    }).load([ref])
    const changedManifest = await createSkillRuntime({
      store: storeOf(validFiles, { manifest: { ...manifest, title: '图层助手 2' } })
    }).load([ref])
    expect(repeated.skills[0]!.hash).toBe(baseline.skills[0]!.hash)
    expect(changedReference.rejected).toEqual([])
    expect(changedReference.skills[0]!.hash).not.toBe(baseline.skills[0]!.hash)
    expect(changedManifest.skills[0]!.hash).not.toBe(baseline.skills[0]!.hash)
  })

  it('rejects a tool-bearing skill when the definition whitelist is empty', async () => {
    const runtime = createSkillRuntime({ store: storeOf(validFiles) })
    const loaded = await runtime.load([ref])
    const narrowed: AgentDefinition = { ...definition, allowedTools: [] }
    expect(runtime.effectiveTools(narrowed, loaded.skills)).toEqual([])
    expect(runtime.skillToolsAllowed(narrowed, loaded.skills[0]!)).toBe(false)
    expect(() => runtime.assertSkillToolsAllowed(narrowed, loaded.skills)).toThrow('SKILL_TOOL_SET_EMPTY')
  })

  it('keeps harness meta tools out of the skill intersection', async () => {
    const runtime = createSkillRuntime({ store: storeOf(validFiles) })
    const loaded = await runtime.load([ref])
    const withMeta: AgentDefinition = {
      ...definition,
      allowedTools: ['skill.read_instructions', 'layer.read', 'layer.preview']
    }
    expect(runtime.effectiveTools(withMeta, loaded.skills)).toEqual(['skill.read_instructions', 'layer.read'])
    expect(() => runtime.assertSkillToolsAllowed(withMeta, loaded.skills)).not.toThrow()
  })

  it('intersects effective tools with every active skill', async () => {
    const runtime = createSkillRuntime({ store: storeOf(validFiles) })
    const loaded = await runtime.load([ref])
    const skill = loaded.skills[0]!
    expect(runtime.effectiveTools(definition, loaded.skills)).toEqual(['layer.read'])
    expect(runtime.skillToolsAllowed(definition, skill)).toBe(true)
    const effective = runtime.effectiveTools(definition, loaded.skills)
    effective.push('layer.write')
    expect(definition.allowedTools).toEqual(['layer.read', 'layer.preview'])
    expect(() => runtime.assertSkillToolsAllowed(definition, loaded.skills)).not.toThrow()
  })

  it('rejects skills whose listed tools target the system or admin namespaces', async () => {
    for (const tool of ['system.exec', 'admin.shell']) {
      const runtime = createSkillRuntime({
        store: storeOf(validFiles, { manifest: { ...manifest, allowedTools: [tool] } })
      })
      const loaded = await runtime.load([ref])
      expect(loaded.skills).toEqual([])
      expect(loaded.rejected[0]).toMatchObject({ reason: 'SKILL_TOOL_NOT_ALLOWED', detail: tool })
    }
  })

  it('rejects missing or oversized files', async () => {
    const runtime = createSkillRuntime({
      store: storeOf([{ path: 'instructions.md', text: 'x'.repeat(5000) }])
    })
    const loaded = await runtime.load([ref])
    expect(loaded.skills).toEqual([])
    expect(loaded.rejected[0]!.reason).toMatch(/SKILL_INVALID|SKILL_BUDGET_EXCEEDED/)
  })

  it('rejects missing instructions, references and resources', async () => {
    const cases: Array<{ files: StoreFileInput[]; overrides?: StoreOverrides; detail: string }> = [
      {
        files: [{ path: 'references/roles.md', text: 'roles' }],
        detail: 'missing_file:instructions.md'
      },
      {
        files: [{ path: 'instructions.md', text: instructions }],
        detail: 'missing_file:references/roles.md'
      },
      {
        files: validFiles,
        overrides: { manifest: { ...manifest, resources: ['resources/example.png'] } },
        detail: 'missing_file:resources/example.png'
      }
    ]
    for (const entry of cases) {
      const runtime = createSkillRuntime({ store: storeOf(entry.files, entry.overrides) })
      const loaded = await runtime.load([ref])
      expect(loaded.skills).toEqual([])
      expect(loaded.rejected[0]).toMatchObject({ reason: 'SKILL_INVALID', detail: entry.detail })
    }
  })

  it('requires declared text files to be text and valid UTF-8', async () => {
    const binaryInstructions = await createSkillRuntime({
      store: storeOf([
        { path: 'instructions.md', bytes: new Uint8Array([0xff]) },
        { path: 'references/roles.md', text: 'roles' }
      ])
    }).load([ref])
    expect(binaryInstructions.rejected[0]).toMatchObject({
      reason: 'SKILL_INVALID',
      detail: 'instructions_not_text'
    })

    const binaryReference = await createSkillRuntime({
      store: storeOf([
        { path: 'instructions.md', text: instructions },
        { path: 'references/roles.md', bytes: new Uint8Array([1, 2, 3]) }
      ])
    }).load([ref])
    expect(binaryReference.rejected[0]).toMatchObject({
      reason: 'SKILL_INVALID',
      detail: 'reference_not_text:references/roles.md'
    })

    const malformedText = await createSkillRuntime({
      store: storeOf([
        { path: 'instructions.md', text: '\uD800' },
        { path: 'references/roles.md', text: 'roles' }
      ])
    }).load([ref])
    expect(malformedText.rejected[0]).toMatchObject({
      reason: 'SKILL_INVALID',
      detail: 'instructions_not_utf8'
    })
  })

  it('enforces per-reference and total byte budgets', async () => {
    const oversizedReference = await createSkillRuntime({
      store: storeOf([
        { path: 'instructions.md', text: instructions },
        { path: 'references/roles.md', text: 'y'.repeat(2000) }
      ])
    }).load([ref])
    expect(oversizedReference.rejected[0]).toMatchObject({
      reason: 'SKILL_BUDGET_EXCEEDED',
      detail: 'reference_too_large:references/roles.md'
    })

    const totalReferences = ['references/a.md', 'references/b.md', 'references/c.md', 'references/d.md']
    const oversizedTotal = await createSkillRuntime({
      store: storeOf(
        [
          { path: 'instructions.md', text: instructions },
          ...totalReferences.map((path) => ({ path, text: 'x'.repeat(1024) }))
        ],
        { manifest: { ...manifest, references: totalReferences } }
      )
    }).load([ref])
    expect(oversizedTotal.rejected[0]).toMatchObject({
      reason: 'SKILL_BUDGET_EXCEEDED',
      detail: 'total_too_large'
    })
  })

  it('rejects declared or encountered scripts', async () => {
    const declared = await createSkillRuntime({
      store: storeOf(validFiles, { manifest: { ...manifest, references: ['references/run.js'] } })
    }).load([ref])
    expect(declared.skills).toEqual([])
    expect(declared.rejected[0]).toMatchObject({ reason: 'SKILL_INVALID', detail: 'invalid_manifest' })

    for (const path of ['scripts/evil.ts', 'notes/run.sh']) {
      const encountered = await createSkillRuntime({
        store: storeOf([...validFiles, { path, text: 'exit 0' }])
      }).load([ref])
      expect(encountered.skills).toEqual([])
      expect(encountered.rejected[0]).toMatchObject({
        reason: 'SKILL_INVALID',
        detail: `script_file:${path}`
      })
    }
  })

  it('rejects duplicate skill ids and repeated versions', async () => {
    const runtime = createSkillRuntime({ store: storeOf(validFiles) })
    const loaded = await runtime.load([ref, { id: 'layer-helper', version: '1.0.1' }])
    expect(loaded.skills.map((skill) => skill.version)).toEqual(['1.0.0'])
    expect(loaded.rejected).toEqual([
      { ref: { id: 'layer-helper', version: '1.0.1' }, reason: 'SKILL_INVALID', detail: 'duplicate_skill' }
    ])

    const repeated = await runtime.load([ref, ref])
    expect(repeated.skills).toHaveLength(1)
    expect(repeated.rejected).toEqual([{ ref, reason: 'SKILL_INVALID', detail: 'duplicate_skill' }])
  })

  it('rejects missing sources, invalid manifests and ref mismatches', async () => {
    const missing = await createSkillRuntime({ store: storeOf([], { missing: true }) }).load([ref])
    expect(missing.rejected[0]).toMatchObject({ reason: 'SKILL_INVALID', detail: 'missing_skill' })

    const mismatch = await createSkillRuntime({
      store: storeOf(validFiles, { manifest: { ...manifest, version: '2.0.0' } })
    }).load([ref])
    expect(mismatch.rejected[0]).toMatchObject({ reason: 'SKILL_INVALID', detail: 'ref_mismatch' })

    const invalid = await createSkillRuntime({
      store: storeOf(validFiles, { manifest: { id: 'layer-helper' } })
    }).load([ref])
    expect(invalid.rejected[0]).toMatchObject({ reason: 'SKILL_INVALID', detail: 'invalid_manifest' })
  })

  it('validates resources without exposing them as references', async () => {
    const runtime = createSkillRuntime({
      store: storeOf(
        [...validFiles, { path: 'resources/example.png', bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) }],
        { manifest: { ...manifest, resources: ['resources/example.png'] } }
      )
    })
    const loaded = await runtime.load([ref])
    expect(loaded.rejected).toEqual([])
    await expect(runtime.readReference(loaded.skills[0]!, 'resources/example.png')).rejects.toMatchObject({
      code: 'SKILL_INVALID'
    })
  })

  it('reads declared references and refuses unknown or over-budget paths', async () => {
    const runtime = createSkillRuntime({ store: storeOf(validFiles) })
    const loaded = await runtime.load([ref])
    const skill = loaded.skills[0]!
    await expect(runtime.readReference(skill, 'references/roles.md')).resolves.toBe('roles')
    await expect(runtime.readReference(skill, 'references/other.md')).rejects.toMatchObject({
      code: 'SKILL_INVALID'
    })

    const tightened: LoadedSkill = { ...skill, limits: { ...skill.limits, maxReferenceBytes: 2 } }
    await expect(runtime.readReference(tightened, 'references/roles.md')).rejects.toMatchObject({
      code: 'SKILL_BUDGET_EXCEEDED'
    })

    const foreign: LoadedSkill = { ...skill, hash: 'f'.repeat(64) }
    await expect(runtime.readReference(foreign, 'references/roles.md')).rejects.toMatchObject({
      code: 'SKILL_INVALID'
    })
  })

  it('rejects invalid refs before reading the store', async () => {
    const runtime = createSkillRuntime({ store: storeOf(validFiles) })
    const loaded = await runtime.load([{ id: 'Bad-Id', version: '1.0.0' }])
    expect(loaded.skills).toEqual([])
    expect(loaded.rejected[0]).toMatchObject({ reason: 'SKILL_INVALID', detail: 'invalid_ref' })
  })

  it('rejects unsafe paths, duplicate files and duplicate declarations', async () => {
    const unsafe = await createSkillRuntime({
      store: storeOf([...validFiles, { path: '../escape.md', text: 'x' }])
    }).load([ref])
    expect(unsafe.rejected[0]).toMatchObject({
      reason: 'SKILL_INVALID',
      detail: 'unsafe_path:../escape.md'
    })

    const duplicate = await createSkillRuntime({
      store: storeOf([...validFiles, { path: 'references/roles.md', text: 'again' }])
    }).load([ref])
    expect(duplicate.rejected[0]).toMatchObject({
      reason: 'SKILL_INVALID',
      detail: 'duplicate_file:references/roles.md'
    })

    const twice = await createSkillRuntime({
      store: storeOf(validFiles, {
        manifest: { ...manifest, references: ['references/roles.md', 'references/roles.md'] }
      })
    }).load([ref])
    expect(twice.rejected[0]).toMatchObject({
      reason: 'SKILL_INVALID',
      detail: 'duplicate_declaration'
    })
  })

  it('requires declared resources to be provided as binary files', async () => {
    const loaded = await createSkillRuntime({
      store: storeOf([...validFiles, { path: 'resources/example.png', text: 'not binary' }], {
        manifest: { ...manifest, resources: ['resources/example.png'] }
      })
    }).load([ref])
    expect(loaded.skills).toEqual([])
    expect(loaded.rejected[0]).toMatchObject({
      reason: 'SKILL_INVALID',
      detail: 'resource_not_binary:resources/example.png'
    })
  })

  it('caps the instruction text at the host byte limit', async () => {
    const oversized = 'a'.repeat(262_145)
    const loaded = await createSkillRuntime({
      store: storeOf(
        [
          { path: 'instructions.md', text: oversized },
          { path: 'references/roles.md', text: 'roles' }
        ],
        { manifest: { ...manifest, limits: { maxReferenceBytes: 1024, maxTotalBytes: 8_388_608 } } }
      )
    }).load([ref])
    expect(loaded.skills).toEqual([])
    expect(loaded.rejected[0]).toMatchObject({
      reason: 'SKILL_INVALID',
      detail: 'instructions_too_large'
    })

    const boundary = await createSkillRuntime({
      store: storeOf(
        [
          { path: 'instructions.md', text: 'a'.repeat(262_144) },
          { path: 'references/roles.md', text: 'roles' }
        ],
        { manifest: { ...manifest, limits: { maxReferenceBytes: 1024, maxTotalBytes: 8_388_608 } } }
      )
    }).load([ref])
    expect(boundary.rejected).toEqual([])
  })

  it('reports undeclared files as ignored without affecting the hash', async () => {
    const baseline = await createSkillRuntime({ store: storeOf(validFiles) }).load([ref])
    const audited = await createSkillRuntime({
      store: storeOf([
        ...validFiles,
        { path: 'notes.md', text: 'audit' },
        { path: 'examples/sample.txt', text: 'sample' }
      ])
    }).load([ref])
    expect(audited.skills[0]!.hash).toBe(baseline.skills[0]!.hash)
    expect(audited.ignored).toEqual([{ ref, paths: ['examples/sample.txt', 'notes.md'] }])
  })

  it('contributes summary sections in binding order and skips pending skills', async () => {
    const runtime = createSkillRuntime({
      store: storeByRef({
        'layer-helper@1.0.0': { manifest, files: validFiles },
        'color-helper@2.1.0': {
          manifest: paletteManifest,
          files: [
            { path: 'instructions.md', text: '# 配色助手\n保持主色一致。' },
            { path: 'references/roles.md', text: 'palette' }
          ]
        }
      })
    })
    const loaded = await runtime.load([ref, { id: 'color-helper', version: '2.1.0' }])
    expect(loaded.rejected).toEqual([])
    expect(runtime.contributeSections(loaded.skills)).toEqual([
      {
        id: 'skill:layer-helper@1.0.0',
        kind: 'summary',
        text: '# 图层助手\n\n判断图层角色并保护锁定图层。\n\n使用 skill.read_instructions 读取指令正文。\n\n可用参考：references/roles.md'
      },
      {
        id: 'skill:color-helper@2.1.0',
        kind: 'summary',
        text: '# 配色助手\n\n保持主色与明暗关系一致。\n\n使用 skill.read_instructions 读取指令正文。\n\n可用参考：references/roles.md'
      }
    ])

    const pending: LoadedSkill = { ...loaded.skills[0]!, status: 'pending_reapproval' }
    expect(runtime.contributeSections([pending, loaded.skills[1]!]).map((section) => section.id)).toEqual([
      'skill:color-helper@2.1.0'
    ])
  })
})
