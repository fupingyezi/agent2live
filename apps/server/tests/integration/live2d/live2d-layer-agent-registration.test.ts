import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { createSkillRuntime, toolSpecOfHandle, validateAgentDefinition } from '@agent2live/agent-runtime'
import type { SkillFile, SkillStore } from '@agent2live/agent-runtime'
import {
  LAYER_DOCUMENT_READ_TOOL_ID,
  LAYER_SELECTION_INSPECT_TOOL_ID,
  LAYER_LOCATE_TOOL_ID,
  LAYER_PREVIEW_TOOL_ID,
  LAYER_CROP_TOOL_ID,
  LAYER_REFERENCE_TOOL_ID,
  LAYER_ASSET_GENERATE_TOOL_ID,
  LAYER_INTERSECT_MASK_TOOL_ID,
  LAYER_SPLIT_BY_COLOR_TOOL_ID,
  LAYER_SPLIT_BY_OCCLUSION_TOOL_ID,
  createLayerAgentToolHandles,
  type LayerAgentToolDeps
} from '../../../src/domains/live2d/layers/agent-tools'
import {
  LAYER_SCRIPT_TOOL_IDS,
  LIVE2D_LAYER_AGENT_SKILL_ID,
  LIVE2D_LAYER_AGENT_SKILL_VERSION,
  LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
  LIVE2D_LAYERS_ANALYZE_ID,
  LIVE2D_LAYERS_DECOMPOSE_ID,
  LIVE2D_LAYERS_IMPORT_PSD_ID,
  LIVE2D_LAYERS_OCCLUSION_ID,
  LIVE2D_LAYERS_OPTIMIZE_ID,
  LIVE2D_LAYERS_SCRIPT_ID,
  LIVE2D_LAYERS_VERIFY_ID,
  live2dLayerAgentDefinitions,
  live2dLayerAnalyzeDefinition,
  live2dLayerOcclusionDefinition,
  live2dLayerOptimizeDefinition,
  live2dLayerScriptDefinition,
  live2dLayerVerifyDefinition
} from '../../../src/domains/live2d/layers/agent-definitions'
import { createLive2DHostDomain } from '../../../src/domains/live2d/agent-domain'
import { createTestApp } from '../../helpers/app'

const repoSkillsDir = fileURLToPath(
  new URL('../../../../../skills/psd-layer-canvas-assistant', import.meta.url)
)

const SKILL_FILES = ['SKILL.md', 'references/workflow-contract.md', 'references/patch-schema.md'] as const

function skillText(path: (typeof SKILL_FILES)[number]): string {
  return readFileSync(`${repoSkillsDir}/${path}`, 'utf8')
}

function fakeSkillStore(allowedTools: readonly string[]): SkillStore {
  const files: SkillFile[] = [
    { path: 'instructions.md', text: skillText('SKILL.md'), bytes: null },
    {
      path: 'references/workflow-contract.md',
      text: skillText('references/workflow-contract.md'),
      bytes: null
    },
    { path: 'references/patch-schema.md', text: skillText('references/patch-schema.md'), bytes: null }
  ]
  return {
    async readManifest(ref) {
      if (ref.id !== LIVE2D_LAYER_AGENT_SKILL_ID || ref.version !== LIVE2D_LAYER_AGENT_SKILL_VERSION) {
        return null
      }
      return {
        manifest: {
          schemaVersion: 'skill-manifest/1',
          id: LIVE2D_LAYER_AGENT_SKILL_ID,
          version: LIVE2D_LAYER_AGENT_SKILL_VERSION,
          title: 'PSD 图层画布助手',
          instructions: 'instructions.md',
          references: ['references/workflow-contract.md', 'references/patch-schema.md'],
          resources: [],
          allowedTools: [...allowedTools],
          limits: { maxReferenceBytes: 262_144, maxTotalBytes: 1_048_576 }
        },
        files
      }
    },
    async listVersions() {
      return [LIVE2D_LAYER_AGENT_SKILL_VERSION]
    }
  }
}

function fakeToolDeps(): LayerAgentToolDeps {
  return {
    documents: {
      get() {
        throw new Error('documents are not used by registration checks')
      }
    } as unknown as LayerAgentToolDeps['documents'],
    assets: {
      getAsset() {
        return { mediaType: 'image/png' }
      },
      openContent() {
        throw new Error('assets are not read by registration checks')
      }
    } as unknown as LayerAgentToolDeps['assets'],
    previews: {
      async render() {
        throw new Error('previews are not rendered by registration checks')
      }
    },
    async generateAsset() {
      throw new Error('asset.generate is not executed by registration checks')
    }
  }
}

describe('live2d layer agent definitions', () => {
  it('validates tool workflows, one pipeline and four child definitions', () => {
    const ids = live2dLayerAgentDefinitions.map((definition) => definition.id)
    expect(ids).toEqual([
      LIVE2D_LAYERS_IMPORT_PSD_ID,
      LIVE2D_LAYERS_DECOMPOSE_ID,
      LIVE2D_LAYERS_OPTIMIZE_ID,
      LIVE2D_LAYERS_ANALYZE_ID,
      LIVE2D_LAYERS_OCCLUSION_ID,
      LIVE2D_LAYERS_SCRIPT_ID,
      LIVE2D_LAYERS_VERIFY_ID
    ])
    expect(new Set(ids).size).toBe(ids.length)
    for (const definition of live2dLayerAgentDefinitions) {
      expect(definition.version).toBe(LIVE2D_LAYERS_AGENT_DEFINITION_VERSION)
      expect(validateAgentDefinition(definition)).toEqual([])
    }
    expect(live2dLayerOptimizeDefinition).toMatchObject({
      kind: 'pipeline',
      limits: { tokenBudget: 500_000 },
      allowedChildren: [
        { definitionId: LIVE2D_LAYERS_ANALYZE_ID, definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION },
        {
          definitionId: LIVE2D_LAYERS_OCCLUSION_ID,
          definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION
        },
        { definitionId: LIVE2D_LAYERS_SCRIPT_ID, definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION },
        { definitionId: LIVE2D_LAYERS_VERIFY_ID, definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION }
      ]
    })
    expect('orchestration' in live2dLayerOptimizeDefinition).toBe(false)
    expect('allowedTools' in live2dLayerOptimizeDefinition).toBe(false)
    for (const child of [
      live2dLayerAnalyzeDefinition,
      live2dLayerOcclusionDefinition,
      live2dLayerScriptDefinition,
      live2dLayerVerifyDefinition
    ]) {
      expect(child.kind).toBe('child')
      expect('orchestration' in child).toBe(false)
      expect('role' in child).toBe(false)
    }
    expect(live2dLayerAgentDefinitions.map((definition) => definition.id)).toEqual(
      expect.arrayContaining(ids)
    )
  })

  it('binds the script child to the versioned layer skill with a matching tool allowlist', async () => {
    const manifestTools = [...LAYER_SCRIPT_TOOL_IDS]
    const runtime = createSkillRuntime({ store: fakeSkillStore(manifestTools) })
    const loaded = await runtime.load([
      { id: LIVE2D_LAYER_AGENT_SKILL_ID, version: LIVE2D_LAYER_AGENT_SKILL_VERSION }
    ])
    expect(loaded.rejected).toEqual([])
    expect(loaded.skills).toHaveLength(1)
    const skill = loaded.skills[0]!
    expect(skill.id).toBe(LIVE2D_LAYER_AGENT_SKILL_ID)
    expect(skill.version).toBe(LIVE2D_LAYER_AGENT_SKILL_VERSION)

    expect(live2dLayerScriptDefinition).toMatchObject({
      skills: [{ id: LIVE2D_LAYER_AGENT_SKILL_ID, version: LIVE2D_LAYER_AGENT_SKILL_VERSION }],
      skillsRequired: true
    })
    for (const toolId of skill.allowedTools) {
      expect(live2dLayerScriptDefinition.allowedTools).toContain(toolId)
    }
    expect(new Set(skill.allowedTools)).toEqual(new Set(live2dLayerScriptDefinition.allowedTools))
    expect(runtime.skillToolsAllowed(live2dLayerScriptDefinition, skill)).toBe(true)

    const instructions = skillText('SKILL.md')
    expect(instructions).toContain('layer.intersect_mask')
    expect(instructions).toContain('layer.split_by_color')
    expect(instructions).toContain('layer.reference')
    expect(instructions).toContain('layer.split_by_occlusion')
    expect(instructions).toContain('live2d-layer-script/3')
    expect(instructions).not.toContain('sandbox.execute_script')
    const patchSchema = skillText('references/patch-schema.md')
    expect(patchSchema).toContain('operations')
    expect(patchSchema).toContain('replace_layer_pixels')
  })

  it('exposes no apply or accept capability to any layer agent definition', () => {
    for (const definition of live2dLayerAgentDefinitions) {
      if (definition.kind === 'pipeline') continue
      for (const toolId of definition.allowedTools) {
        expect(toolId).not.toMatch(/apply|accept/i)
      }
    }
    expect('allowedTools' in live2dLayerOptimizeDefinition).toBe(false)
  })
})

describe('live2d layer analyst budgets', () => {
  it('bounds analysts by wall time and tokens instead of tool call counts', () => {
    expect(live2dLayerAnalyzeDefinition.limits).toMatchObject({
      maxWallTimeMs: 180_000,
      contextBudgetTokens: 64_000
    })
    expect(live2dLayerAnalyzeDefinition.limits).not.toHaveProperty('maxToolCalls')
    expect(live2dLayerAnalyzeDefinition.limits).not.toHaveProperty('maxSteps')
  })
})

describe('live2d layer agent tools', () => {
  it('declares read tools, proposal previews and an approval-gated generator', () => {
    const handles = createLayerAgentToolHandles(fakeToolDeps())
    expect(handles.map((handle) => handle.id)).toEqual([
      LAYER_DOCUMENT_READ_TOOL_ID,
      LAYER_SELECTION_INSPECT_TOOL_ID,
      LAYER_LOCATE_TOOL_ID,
      LAYER_PREVIEW_TOOL_ID,
      LAYER_ASSET_GENERATE_TOOL_ID,
      LAYER_CROP_TOOL_ID,
      LAYER_REFERENCE_TOOL_ID,
      LAYER_INTERSECT_MASK_TOOL_ID,
      LAYER_SPLIT_BY_COLOR_TOOL_ID,
      LAYER_SPLIT_BY_OCCLUSION_TOOL_ID
    ])
    const specs = handles.map((handle) => toolSpecOfHandle(handle))
    expect(specs[0]).toMatchObject({
      sideEffect: 'read',
      approval: 'never',
      concurrency: 'safe',
      scope: { kinds: ['live2dDocument'], requiresBase: true }
    })
    expect(specs[1]).toMatchObject({
      sideEffect: 'read',
      approval: 'never',
      scope: { kinds: ['live2dDocument'], requiresBase: true }
    })
    // 定位只登记一张证据图，不改文档，与预览同属候选类副作用。
    expect(specs[2]).toMatchObject({
      sideEffect: 'proposal',
      approval: 'never',
      scope: { kinds: ['live2dDocument'], requiresBase: true }
    })
    expect(specs[3]).toMatchObject({
      sideEffect: 'proposal',
      approval: 'never',
      scope: { kinds: ['live2dDocument'], requiresBase: true }
    })
    expect(specs[4]).toMatchObject({
      sideEffect: 'external',
      approval: 'always',
      concurrency: 'exclusive',
      scope: { kinds: ['live2dDocument'], requiresBase: true }
    })
    expect(specs[5]).toMatchObject({
      id: LAYER_CROP_TOOL_ID,
      sideEffect: 'proposal',
      approval: 'never',
      concurrency: 'safe',
      scope: { kinds: ['live2dDocument'], requiresBase: true }
    })
    for (const index of [6, 7, 8, 9]) {
      expect(specs[index]).toMatchObject({
        sideEffect: 'proposal',
        approval: 'never',
        concurrency: 'safe',
        scope: { kinds: ['live2dDocument'], requiresBase: true }
      })
    }
    for (const handle of handles) {
      expect(handle.id).not.toMatch(/apply|accept/i)
    }
  })
})

describe('live2d layer operator registration', () => {
  it('removes sandbox tools from the script child and registers the host operators', async () => {
    expect(live2dLayerScriptDefinition.allowedTools).toContain(LAYER_REFERENCE_TOOL_ID)
    expect(live2dLayerScriptDefinition.allowedTools).toContain(LAYER_INTERSECT_MASK_TOOL_ID)
    expect(live2dLayerScriptDefinition.allowedTools).toContain(LAYER_SPLIT_BY_COLOR_TOOL_ID)
    expect(live2dLayerScriptDefinition.allowedTools).toContain(LAYER_SPLIT_BY_OCCLUSION_TOOL_ID)
    expect(live2dLayerOcclusionDefinition.allowedTools).toContain(LAYER_REFERENCE_TOOL_ID)
    expect(live2dLayerVerifyDefinition.allowedTools).toContain(LAYER_REFERENCE_TOOL_ID)
    expect(live2dLayerScriptDefinition.allowedTools).not.toContain('sandbox.execute_script')
    expect(live2dLayerScriptDefinition.allowedTools).not.toContain('sandbox.append_script')
    expect('allowedTools' in live2dLayerOptimizeDefinition).toBe(false)
    expect(live2dLayerAnalyzeDefinition.allowedTools).not.toContain('sandbox.execute_script')
    expect(live2dLayerVerifyDefinition.allowedTools).not.toContain('sandbox.execute_script')

    const ctx = await createTestApp()
    try {
      expect(ctx.services.live2dLayerAgent).toBeDefined()
      expect(ctx.services.agent.sideEffectOf(LAYER_DOCUMENT_READ_TOOL_ID)).toBe('read')
      expect(ctx.services.agent.sideEffectOf(LAYER_SELECTION_INSPECT_TOOL_ID)).toBe('read')
      expect(ctx.services.agent.sideEffectOf(LAYER_PREVIEW_TOOL_ID)).toBe('proposal')
      expect(ctx.services.agent.sideEffectOf(LAYER_ASSET_GENERATE_TOOL_ID)).toBe('external')
      expect(ctx.services.agent.sideEffectOf(LAYER_INTERSECT_MASK_TOOL_ID)).toBe('proposal')
      expect(ctx.services.agent.sideEffectOf(LAYER_SPLIT_BY_COLOR_TOOL_ID)).toBe('proposal')
      expect(ctx.services.agent.sideEffectOf(LAYER_REFERENCE_TOOL_ID)).toBe('proposal')
      expect(ctx.services.agent.sideEffectOf(LAYER_SPLIT_BY_OCCLUSION_TOOL_ID)).toBe('proposal')
      const domain = createLive2DHostDomain({ documents: ctx.services.live2dDocuments })
      const ids = domain.definitions.map((definition) => definition.id)
      expect(ids).toEqual(
        expect.arrayContaining([
          LIVE2D_LAYERS_OPTIMIZE_ID,
          LIVE2D_LAYERS_ANALYZE_ID,
          LIVE2D_LAYERS_OCCLUSION_ID
        ])
      )
      expect(new Set(ids).size).toBe(ids.length)
    } finally {
      await ctx.close()
    }
  })
})
