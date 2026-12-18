import { describe, expect, it } from 'vitest'
import { createSkillRuntime, type SkillRuntime } from '../runtime'
import {
  createSkillReadInstructionsTool,
  createSkillReadReferenceTool,
  skillReadReferenceOutputSchema
} from '../tool'
import type { LoadedSkill, SkillFile, SkillRef, SkillStore } from '../types'
import { createToolRegistry } from '../../tools/registry'

const referenceText = 'a你b'

const manifest = {
  schemaVersion: 'skill-manifest/1',
  id: 'layer-helper',
  version: '1.0.0',
  title: '图层助手',
  instructions: 'instructions.md',
  references: ['references/roles.md'],
  resources: [],
  allowedTools: ['layer.read'],
  limits: { maxReferenceBytes: 1024, maxTotalBytes: 4096 }
}

const ref: SkillRef = { id: 'layer-helper', version: '1.0.0' }

const files: SkillFile[] = [
  { path: 'instructions.md', text: '# 图层助手\n按角色判断图层归属。', bytes: null },
  { path: 'references/roles.md', text: referenceText, bytes: null }
]

function storeOf(): SkillStore {
  return {
    async readManifest() {
      return { manifest, files }
    },
    async listVersions() {
      return ['1.0.0']
    }
  }
}

async function loadedFixture(): Promise<{ runtime: SkillRuntime; skill: LoadedSkill }> {
  const runtime = createSkillRuntime({ store: storeOf() })
  const loaded = await runtime.load([ref])
  expect(loaded.rejected).toEqual([])
  return { runtime, skill: loaded.skills[0]! }
}

/** 大体积参考的夹具：清单限额放宽到宿主上限，其余结构不变。 */
async function largeReferenceFixture(text: string): Promise<{ runtime: SkillRuntime; skill: LoadedSkill }> {
  const largeManifest = {
    ...manifest,
    limits: { maxReferenceBytes: 1_048_576, maxTotalBytes: 2_000_000 }
  }
  const runtime = createSkillRuntime({
    store: {
      async readManifest() {
        return {
          manifest: largeManifest,
          files: [files[0]!, { path: 'references/roles.md', text, bytes: null }]
        }
      },
      async listVersions() {
        return ['1.0.0']
      }
    }
  })
  const loaded = await runtime.load([ref])
  expect(loaded.rejected).toEqual([])
  return { runtime, skill: loaded.skills[0]! }
}

const toolOutputLimit = 262_144

function serializedSize(output: { text: string; truncated: boolean; bytes: number }): number {
  return Buffer.byteLength(JSON.stringify(output), 'utf8')
}

async function runTool(
  runtime: SkillRuntime,
  skills: readonly LoadedSkill[],
  input: unknown,
  remainingContextTokens: number
) {
  const registry = createToolRegistry()
  registry.register(createSkillReadReferenceTool(runtime, skills))
  const prepared = registry.prepare({
    toolId: 'skill.read_reference',
    version: '1.0.0',
    argumentsJson: JSON.stringify(input),
    allowedTools: ['skill.read_reference']
  })
  if (!prepared.ok) return prepared
  return registry.executePrepared(prepared.call, {
    runId: 'arun_1',
    callId: 'call_1',
    signal: new AbortController().signal,
    clock: { now: () => 1000 },
    budget: { remainingContextTokens },
    snapshot: null
  })
}

function notFoundFailure(skillId: string) {
  return { ok: false, code: 'SKILL_NOT_FOUND', diagnostics: { skillId } }
}

function undeclaredReferenceFailure() {
  return {
    ok: false,
    code: 'SKILL_INVALID',
    detail: 'reference_not_declared',
    diagnostics: { detail: 'reference_not_declared', path: 'references/other.md' }
  }
}

describe('skill.read_reference', () => {
  it('returns the declared reference in full when the budget fits', async () => {
    const { runtime, skill } = await loadedFixture()
    const outcome = await runTool(
      runtime,
      [skill],
      { skillId: 'layer-helper', path: 'references/roles.md' },
      16_000
    )
    expect(outcome.ok).toBe(true)
    if (outcome.ok) {
      expect(outcome.output).toEqual({ text: referenceText, truncated: false, bytes: 5 })
      expect(outcome.outputHash).toMatch(/^[0-9a-f]{64}$/)
    }
  })

  it('accepts a version-qualified skill id for references', async () => {
    const { runtime, skill } = await loadedFixture()
    const outcome = await runTool(
      runtime,
      [skill],
      { skillId: 'layer-helper@1.0.0', path: 'references/roles.md' },
      16_000
    )
    expect(outcome).toMatchObject({ ok: true, output: { text: referenceText } })
  })

  it('truncates on a UTF-8 boundary within the remaining context budget', async () => {
    const { runtime, skill } = await loadedFixture()
    // 「a」1 字节 +「你」3 字节 +「b」1 字节；预算 1 token 只放得下 3 字节，必须退到「你」之前。
    const outcome = await runTool(
      runtime,
      [skill],
      { skillId: 'layer-helper', path: 'references/roles.md' },
      1
    )
    expect(outcome.ok).toBe(true)
    if (outcome.ok) {
      expect(outcome.output).toEqual({ text: 'a', truncated: true, bytes: 5 })
    }
  })

  it('returns an empty truncated fragment when no context budget remains', async () => {
    const { runtime, skill } = await loadedFixture()
    const outcome = await runTool(
      runtime,
      [skill],
      { skillId: 'layer-helper', path: 'references/roles.md' },
      0
    )
    expect(outcome.ok).toBe(true)
    if (outcome.ok) {
      expect(outcome.output).toEqual({ text: '', truncated: true, bytes: 5 })
    }
  })

  it('truncates a 300KiB reference so the serialized envelope fits the tool limit', async () => {
    const reference = 'a'.repeat(300 * 1024)
    const { runtime, skill } = await largeReferenceFixture(reference)
    const outcome = await runTool(
      runtime,
      [skill],
      { skillId: 'layer-helper', path: 'references/roles.md' },
      100_000
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    const output = outcome.output as { text: string; truncated: boolean; bytes: number }
    expect(output.truncated).toBe(true)
    expect(output.bytes).toBe(reference.length)
    expect(serializedSize(output)).toBeLessThanOrEqual(toolOutputLimit)
    expect(output.text.length).toBeGreaterThan(0)
    expect(reference.startsWith(output.text)).toBe(true)
  })

  it('shrinks an escape-heavy reference until JSON escaping fits the limit', async () => {
    // 每个组合 3 个字符，JSON 转义后变成 6 字节；正文字节远低于上限，但信封会超。
    const reference = '\n"\\'.repeat(60_000)
    expect(reference.length).toBeLessThan(toolOutputLimit)
    const { runtime, skill } = await largeReferenceFixture(reference)
    const outcome = await runTool(
      runtime,
      [skill],
      { skillId: 'layer-helper', path: 'references/roles.md' },
      100_000
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    const output = outcome.output as { text: string; truncated: boolean; bytes: number }
    expect(output.truncated).toBe(true)
    expect(serializedSize(output)).toBeLessThanOrEqual(toolOutputLimit)
    expect(reference.startsWith(output.text)).toBe(true)
  })

  it('shrinks a reference at the raw byte cap so the envelope still fits', async () => {
    const reference = 'a'.repeat(toolOutputLimit)
    const { runtime, skill } = await largeReferenceFixture(reference)
    const outcome = await runTool(
      runtime,
      [skill],
      { skillId: 'layer-helper', path: 'references/roles.md' },
      100_000
    )
    expect(outcome.ok).toBe(true)
    if (!outcome.ok) return
    const output = outcome.output as { text: string; truncated: boolean; bytes: number }
    expect(output.truncated).toBe(true)
    expect(serializedSize(output)).toBeLessThanOrEqual(toolOutputLimit)
    expect(reference.startsWith(output.text)).toBe(true)
  })

  it('refuses unknown or inactive skills', async () => {
    const { runtime, skill } = await loadedFixture()
    const unknown = await runTool(runtime, [skill], { skillId: 'other', path: 'references/roles.md' }, 16_000)
    expect(unknown).toEqual(notFoundFailure('other'))

    const pending: LoadedSkill = { ...skill, status: 'pending_reapproval' }
    const inactive = await runTool(
      runtime,
      [pending],
      { skillId: 'layer-helper', path: 'references/roles.md' },
      16_000
    )
    expect(inactive).toEqual(notFoundFailure('layer-helper'))
  })

  it('propagates undeclared path errors from the runtime', async () => {
    const { runtime, skill } = await loadedFixture()
    const outcome = await runTool(
      runtime,
      [skill],
      { skillId: 'layer-helper', path: 'references/other.md' },
      16_000
    )
    expect(outcome).toEqual(undeclaredReferenceFailure())
  })

  it('rejects inputs outside the strict schema', async () => {
    const { runtime, skill } = await loadedFixture()
    const extra = await runTool(
      runtime,
      [skill],
      { skillId: 'layer-helper', path: 'references/roles.md', extra: true },
      16_000
    )
    expect(extra).toEqual({ ok: false, code: 'TOOL_INPUT_INVALID', detail: expect.any(String) })
  })

  it('keeps a strict three-field output schema', () => {
    expect(skillReadReferenceOutputSchema.safeParse({ text: '', truncated: true, bytes: 0 }).success).toBe(
      true
    )
    expect(
      skillReadReferenceOutputSchema.safeParse({ text: '', truncated: true, bytes: 0, reason: 'budget' })
        .success
    ).toBe(false)
    expect(skillReadReferenceOutputSchema.safeParse({ text: '', truncated: false }).success).toBe(false)
  })
})

describe('skill.read_instructions', () => {
  it('returns the active skill instructions on demand', async () => {
    const { runtime, skill } = await loadedFixture()
    const registry = createToolRegistry()
    registry.register(createSkillReadInstructionsTool(runtime, [skill]))
    const prepared = registry.prepare({
      toolId: 'skill.read_instructions',
      version: '1.0.0',
      argumentsJson: JSON.stringify({ skillId: 'layer-helper' }),
      allowedTools: ['skill.read_instructions']
    })
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    const outcome = await registry.executePrepared(prepared.call, {
      runId: 'arun_1',
      callId: 'call_1',
      signal: new AbortController().signal,
      clock: { now: () => 1000 },
      budget: { remainingContextTokens: 16_000 },
      snapshot: null
    })
    expect(outcome).toMatchObject({
      ok: true,
      output: { text: '# 图层助手\n按角色判断图层归属。', truncated: false }
    })
  })

  it('accepts a version-qualified skill id for instructions', async () => {
    const { runtime, skill } = await loadedFixture()
    const registry = createToolRegistry()
    registry.register(createSkillReadInstructionsTool(runtime, [skill]))
    const prepared = registry.prepare({
      toolId: 'skill.read_instructions',
      version: '1.0.0',
      argumentsJson: JSON.stringify({ skillId: 'layer-helper@1.0.0' }),
      allowedTools: ['skill.read_instructions']
    })
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    const outcome = await registry.executePrepared(prepared.call, {
      runId: 'arun_1',
      callId: 'call_1',
      signal: new AbortController().signal,
      clock: { now: () => 1000 },
      budget: { remainingContextTokens: 16_000 },
      snapshot: null
    })
    expect(outcome).toMatchObject({ ok: true, output: { text: expect.stringContaining('图层助手') } })
  })
})
