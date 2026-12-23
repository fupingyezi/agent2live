import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { LAYER_VALIDATE_TOOL_ID, hashCanonical, newId } from '@agent2live/contracts'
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
  LAYER_SPLIT_BY_PATH_TOOL_ID,
  BOARD_LIST_TOOL_ID,
  BOARD_VIEW_TOOL_ID,
  createLayerAgentToolHandles,
  type LayerAgentToolDeps
} from '../../../src/domains/live2d/layers/agent-tools'
import {
  LAYER_OPTIMIZE_TOOL_IDS,
  LIVE2D_LAYER_AGENT_SKILL_ID,
  LIVE2D_LAYER_AGENT_SKILL_VERSION,
  LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
  LIVE2D_LAYERS_DECOMPOSE_ID,
  LIVE2D_LAYERS_IMPORT_PSD_ID,
  LIVE2D_LAYERS_OPTIMIZE_ID,
  LIVE2D_LAYERS_STATE_ID,
  live2dLayerAgentDefinitions,
  live2dLayerOptimizeDefinition
} from '../../../src/domains/live2d/layers/agent-definitions'
import { createLive2DHostDomain } from '../../../src/domains/live2d/agent-domain'
import { LayerAgentAdapter } from '../../../src/domains/live2d/layers/layer-agent-adapter'
import { LayerPreviewService } from '../../../src/domains/live2d/layers/preview-service'
import { createTestApp } from '../../helpers/app'
import { seedLive2DM0 } from '../../helpers/seed-live2d-m0'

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
    },
    async validateProposal() {
      return { ok: true, issues: [] }
    }
  }
}

describe('live2d layer agent definitions', () => {
  it('validates the deterministic workflows and the single-agent optimizer', () => {
    const ids = live2dLayerAgentDefinitions.map((definition) => definition.id)
    expect(ids).toEqual([
      LIVE2D_LAYERS_IMPORT_PSD_ID,
      LIVE2D_LAYERS_DECOMPOSE_ID,
      LIVE2D_LAYERS_OPTIMIZE_ID,
      LIVE2D_LAYERS_STATE_ID
    ])
    expect(new Set(ids).size).toBe(ids.length)
    for (const definition of live2dLayerAgentDefinitions) {
      expect(definition.version).toBe(LIVE2D_LAYERS_AGENT_DEFINITION_VERSION)
      expect(validateAgentDefinition(definition)).toEqual([])
    }
    expect(live2dLayerOptimizeDefinition).toMatchObject({
      kind: 'single',
      limits: { tokenBudget: 500_000, maxOutputTokens: 32_768 }
    })
    expect('pipeline' in live2dLayerOptimizeDefinition).toBe(false)
    expect('allowedChildren' in live2dLayerOptimizeDefinition).toBe(false)
  })

  it('binds the optimizer to the versioned layer skill with a matching tool allowlist', async () => {
    const manifestTools = [...LAYER_OPTIMIZE_TOOL_IDS]
    const runtime = createSkillRuntime({ store: fakeSkillStore(manifestTools) })
    const loaded = await runtime.load([
      { id: LIVE2D_LAYER_AGENT_SKILL_ID, version: LIVE2D_LAYER_AGENT_SKILL_VERSION }
    ])
    expect(loaded.rejected).toEqual([])
    expect(loaded.skills).toHaveLength(1)
    const skill = loaded.skills[0]!
    expect(skill.id).toBe(LIVE2D_LAYER_AGENT_SKILL_ID)
    expect(skill.version).toBe(LIVE2D_LAYER_AGENT_SKILL_VERSION)

    expect(live2dLayerOptimizeDefinition).toMatchObject({
      skills: [{ id: LIVE2D_LAYER_AGENT_SKILL_ID, version: LIVE2D_LAYER_AGENT_SKILL_VERSION }],
      skillsRequired: true
    })
    for (const toolId of skill.allowedTools) {
      expect(live2dLayerOptimizeDefinition.allowedTools).toContain(toolId)
    }
    expect(new Set(skill.allowedTools)).toEqual(new Set(live2dLayerOptimizeDefinition.allowedTools))
    expect(runtime.skillToolsAllowed(live2dLayerOptimizeDefinition, skill)).toBe(true)

    const instructions = skillText('SKILL.md')
    expect(instructions).toContain('layer.intersect_mask')
    expect(instructions).toContain('layer.split_by_color')
    expect(instructions).toContain('layer.reference')
    expect(instructions).toContain('layer.split_by_occlusion')
    expect(instructions).toContain('layer.validate')
    expect(instructions).toContain('evidence')
    expect(instructions).not.toContain('live2d-layer-script/3')
    expect(instructions).toContain('sandbox.execute_script')
    const patchSchema = skillText('references/patch-schema.md')
    expect(patchSchema).toContain('operations')
    expect(patchSchema).toContain('replace_layer_pixels')
    expect(patchSchema).toContain('layer.validate')
    expect(patchSchema).toContain('live2d-layer-agent-proposal/2')
  })

  it('exposes no apply or accept capability to any layer agent tool allowlist', () => {
    for (const definition of live2dLayerAgentDefinitions) {
      if (definition.kind === 'pipeline') continue
      for (const toolId of definition.allowedTools) {
        expect(toolId).not.toMatch(/apply|accept/i)
      }
    }
    expect(live2dLayerOptimizeDefinition.allowedTools).toContain(LAYER_VALIDATE_TOOL_ID)
  })
})

describe('live2d layer agent tools', () => {
  it('declares read tools, proposal previews, a read-only validator and an approval-gated generator', () => {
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
      LAYER_SPLIT_BY_PATH_TOOL_ID,
      LAYER_SPLIT_BY_OCCLUSION_TOOL_ID,
      LAYER_VALIDATE_TOOL_ID,
      BOARD_LIST_TOOL_ID,
      BOARD_VIEW_TOOL_ID,
      'facial.prepare'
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
    for (const index of [6, 7, 8, 9, 10]) {
      expect(specs[index]).toMatchObject({
        sideEffect: 'proposal',
        approval: 'never',
        concurrency: 'safe',
        scope: { kinds: ['live2dDocument'], requiresBase: true }
      })
    }
    expect(specs[11]).toMatchObject({
      id: LAYER_VALIDATE_TOOL_ID,
      sideEffect: 'read',
      approval: 'never',
      concurrency: 'safe',
      scope: { kinds: ['live2dDocument'], requiresBase: true }
    })
    expect(specs[12]).toMatchObject({
      id: BOARD_LIST_TOOL_ID,
      sideEffect: 'read',
      approval: 'never',
      concurrency: 'safe',
      scope: { kinds: ['live2dDocument'], requiresBase: true }
    })
    expect(specs[13]).toMatchObject({
      id: BOARD_VIEW_TOOL_ID,
      sideEffect: 'proposal',
      approval: 'never',
      concurrency: 'safe',
      scope: { kinds: ['live2dDocument'], requiresBase: true }
    })
    for (const handle of handles) {
      expect(handle.id).not.toMatch(/apply|accept/i)
    }
  })
})

describe('live2d layer operator registration', () => {
  it('offers sandbox tools only to the optimizer alongside preview and validation', async () => {
    expect(live2dLayerOptimizeDefinition.allowedTools).toContain(LAYER_REFERENCE_TOOL_ID)
    expect(live2dLayerOptimizeDefinition.allowedTools).toContain(LAYER_INTERSECT_MASK_TOOL_ID)
    expect(live2dLayerOptimizeDefinition.allowedTools).toContain(LAYER_SPLIT_BY_COLOR_TOOL_ID)
    expect(live2dLayerOptimizeDefinition.allowedTools).toContain(LAYER_SPLIT_BY_OCCLUSION_TOOL_ID)
    expect(live2dLayerOptimizeDefinition.allowedTools).toContain(LAYER_SPLIT_BY_PATH_TOOL_ID)
    expect(live2dLayerOptimizeDefinition.allowedTools).toContain(LAYER_VALIDATE_TOOL_ID)
    expect(live2dLayerOptimizeDefinition.allowedTools).toContain('sandbox.execute_script')
    expect(live2dLayerOptimizeDefinition.allowedTools).toContain('sandbox.append_script')
    for (const definition of live2dLayerAgentDefinitions) {
      if (definition.kind === 'pipeline' || definition.id === LIVE2D_LAYERS_OPTIMIZE_ID) continue
      expect(definition.allowedTools.some((id) => id.startsWith('sandbox.'))).toBe(false)
    }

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
      expect(ctx.services.agent.sideEffectOf(LAYER_SPLIT_BY_PATH_TOOL_ID)).toBe('proposal')
      expect(ctx.services.agent.sideEffectOf(LAYER_VALIDATE_TOOL_ID)).toBe('read')
      const domain = createLive2DHostDomain({ documents: ctx.services.live2dDocuments })
      const ids = domain.definitions.map((definition) => definition.id)
      expect(ids).toEqual(expect.arrayContaining([LIVE2D_LAYERS_OPTIMIZE_ID, LIVE2D_LAYERS_IMPORT_PSD_ID]))
      expect(new Set(ids).size).toBe(ids.length)
    } finally {
      await ctx.close()
    }
  })
})

describe('layer agent definition version recovery', () => {
  it.each(['7.2.0', '7.3.0'])(
    'skips completed optimizer runs from the retired %s definition',
    async (version) => {
      const ctx = await createTestApp()
      try {
        const seed = await seedLive2DM0(ctx)
        const runId = newId('agentRun')
        const sessionId = newId('agentSession')
        const now = ctx.clock.now()
        ctx.db.prepare('insert into agent_sessions (id, created_at) values (?, ?)').run(sessionId, now)
        ctx.db
          .prepare(
            `insert into agent_runs
             (id, session_id, parent_run_id, definition_id, definition_version, scope_kind, scope_id,
              status, input_hash, context_json, provider_connection_id, provider_model_id, idempotency_key,
              output_json, error_code, created_at, finished_at)
             values (?, ?, null, ?, ?, 'live2dDocument', ?, 'completed', ?, ?, null, null, ?, null, null, ?, ?)`
          )
          .run(
            runId,
            sessionId,
            LIVE2D_LAYERS_OPTIMIZE_ID,
            version,
            seed.documentIds.layers,
            hashCanonical({ runId }),
            JSON.stringify({
              input: {
                projectVersionId: seed.live2dProjectVersionId,
                documentId: seed.documentIds.layers,
                documentKind: 'layers',
                intent: '补层'
              },
              baseHashes: {
                live2dDocument: ctx.services.live2dDocuments.get(seed.documentIds.layers).contentHash
              },
              snapshotRef: null
            }),
            `retired-${version}-${runId}`,
            now,
            now
          )
        const run = await ctx.services.agent.harness.getRun(runId)
        const adapter = new LayerAgentAdapter({
          db: ctx.db,
          documents: ctx.services.live2dDocuments,
          editRuns: ctx.services.live2dEditRuns,
          previews: new LayerPreviewService({ assets: ctx.services.assets }),
          assets: ctx.services.assets
        })
        expect(await adapter.finalizeCompletedRun(run!)).toBe('skipped')
        expect(ctx.services.live2dEditRuns.listForDocument(seed.documentIds.layers)).toEqual([])
      } finally {
        await ctx.close()
      }
    }
  )
})
