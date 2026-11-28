import { describe, expect, it } from 'vitest'
import { createSkillRuntime, type SkillRuntime } from './runtime'
import { createSkillReadReferenceTool, skillReadReferenceOutputSchema } from './tool'
import type { LoadedSkill, SkillFile, SkillRef, SkillStore } from './types'
import { createToolRegistry } from '../tools/registry'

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
    budget: { remainingContextTokens }
  })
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

  it('refuses unknown or inactive skills', async () => {
    const { runtime, skill } = await loadedFixture()
    const unknown = await runTool(runtime, [skill], { skillId: 'other', path: 'references/roles.md' }, 16_000)
    expect(unknown).toEqual({ ok: false, code: 'SKILL_NOT_FOUND' })

    const pending: LoadedSkill = { ...skill, status: 'pending_reapproval' }
    const inactive = await runTool(
      runtime,
      [pending],
      { skillId: 'layer-helper', path: 'references/roles.md' },
      16_000
    )
    expect(inactive).toEqual({ ok: false, code: 'SKILL_NOT_FOUND' })
  })

  it('propagates undeclared path errors from the runtime', async () => {
    const { runtime, skill } = await loadedFixture()
    const outcome = await runTool(
      runtime,
      [skill],
      { skillId: 'layer-helper', path: 'references/other.md' },
      16_000
    )
    expect(outcome).toEqual({ ok: false, code: 'SKILL_INVALID' })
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
