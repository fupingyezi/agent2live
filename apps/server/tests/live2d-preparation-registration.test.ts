import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  SUITABILITY_CHECK_IDS,
  newId,
  type Live2DDocumentDto,
  type TargetRequirements
} from '@agent2live/contracts'
import {
  toolSpecOfHandle,
  validateAgentDefinition,
  type SandboxBackend,
  type ToolHandle,
  type ToolSpecification
} from '@agent2live/agent-runtime'
import { openDatabase } from '../src/db/client'
import { migrate } from '../src/db/migrate'
import { createLive2DHostDomain, type AgentDomainRegistration } from '../src/live2d/agent-domain'
import type { Live2DDocumentService } from '../src/live2d/documents'
import type { AssetService } from '../src/services/assets'
import type { ProviderConnectionService } from '../src/services/provider-connections'
import type { ProviderInvocationService } from '../src/services/provider-invocations'
import type { ProviderRegistry } from '../src/services/provider-registry'
import { createAgentRuntime } from '../src/agent/adapter'
import {
  LIVE2D_PREPARATION_AUDIT_MODEL_ID,
  LIVE2D_PREPARATION_AUDIT_PROPOSAL_SCHEMA,
  LIVE2D_PREPARATION_AUDIT_SCRIPT_ID,
  LIVE2D_PREPARATION_DEFINITION_VERSION,
  LIVE2D_PREPARATION_PLAN_ID,
  LIVE2D_PREPARATION_PLAN_PROPOSAL_SCHEMA,
  LIVE2D_PREPARATION_READY_ART_ID,
  LIVE2D_PREPARATION_READY_ART_PROPOSAL_SCHEMA,
  live2dPreparationAuditModelDefinition,
  live2dPreparationAuditScriptDefinition,
  live2dPreparationDefinitions,
  live2dPreparationPlanDefinition,
  live2dPreparationReadyArtDefinition,
  preparationAuditScriptInput,
  preparationPlanOutputSchema
} from '../src/agent/definitions/live2d-preparation'
import {
  IMAGE_GENERATE_TOOL_ID,
  IMAGE_INSPECT_TOOL_ID,
  IMAGE_OBSERVE_TOOL_ID,
  LIVE2D_PREPARATION_TOOL_VERSION,
  createPreparationToolHandles,
  preparationGenerateInputSchema,
  preparationInspectInputSchema,
  preparationObserveInputSchema,
  readyArtGenerationResultSchema,
  scriptAuditResultSchema,
  visionObserveResultSchema,
  type PreparationGenerateInput,
  type PreparationInspectInput,
  type PreparationObserveInput,
  type PreparationToolContext,
  type ReadyArtGenerationResult,
  type ScriptAuditResult,
  type VisionObserveResult
} from '../src/agent/tools/live2d-preparation'
import { createTestApp } from './helpers/app'
import { seedLive2DM0 } from './helpers/seed-live2d-m0'

const migrations = fileURLToPath(new URL('../migrations', import.meta.url))

const PROJECT_VERSION_ID = 'l2dpv_registration'
const CONTENT_HASH = 'a'.repeat(64)

const TARGET: TargetRequirements = {
  schemaVersion: 'live2d-target-requirements/1',
  bodyRange: 'full_body',
  requireHands: true,
  requireFeet: false,
  expressions: [],
  mouthShapes: 'basic',
  motionRange: 'medium',
  background: 'transparent'
}

const RESERVED_TOOL_IDS = [
  'sandbox.execute_script',
  'artifact.read',
  'skill.read_reference',
  'agent.ask_user',
  'orchestration.dispatch'
] as const

const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

function scriptAuditResult(): ScriptAuditResult {
  return {
    schemaVersion: 'live2d-script-audit/1',
    width: 320,
    height: 480,
    checks: SUITABILITY_CHECK_IDS.map((id) => ({
      id,
      status: 'pass' as const,
      message: '检查完成'
    })),
    foreground: { bbox: [12, 8, 300, 460], coverage: 0.42 },
    metrics: { alphaCoverage: 0.42, edgeContrast: 0.8 }
  }
}

function observeResult(): VisionObserveResult {
  return {
    schemaVersion: 'live2d-vision-observe/1',
    crops: [{ cropId: 'head', assetId: 'ast_crop_head', width: 256, height: 256 }],
    summary: '头部与双手清晰'
  }
}

function generateResult(): ReadyArtGenerationResult {
  return {
    schemaVersion: 'live2d-ready-art-generation/1',
    candidates: [{ assetId: 'ast_ready_art', width: 1024, height: 1536 }],
    providerVersion: 'mock-image/1'
  }
}

function documentDto(
  id: string,
  kind: Live2DDocumentDto['kind'],
  state: Record<string, unknown>
): Live2DDocumentDto {
  return {
    id,
    live2dProjectVersionId: PROJECT_VERSION_ID,
    kind,
    state,
    contentHash: CONTENT_HASH,
    createdAt: 1,
    updatedAt: 1,
    rowVersion: 1
  }
}

interface FakeDocuments {
  documents: Live2DDocumentService
  context: { documentId: string; documentKind: string; projectVersionId: string }
  preparation: Live2DDocumentDto
}

function fakeDocuments(): FakeDocuments {
  const preparation = documentDto('l2ddoc_preparation', 'preparation', {
    subjectAssetId: 'ast_subject',
    target: TARGET,
    planHash: 'b'.repeat(64),
    identityAnchors: ['银色短发']
  })
  const layers = documentDto('l2ddoc_layers', 'layers', {})
  const rig = documentDto('l2ddoc_rig', 'rig', {})
  const byId = new Map([preparation, layers, rig].map((document) => [document.id, document]))
  const documents = {
    get(documentId: string) {
      const document = byId.get(documentId)
      if (!document) throw new Error(`missing live2d document ${documentId}`)
      return document
    },
    listVersionDocuments() {
      return [preparation, layers, rig]
    }
  }
  return {
    documents: documents as unknown as Live2DDocumentService,
    context: {
      documentId: preparation.id,
      documentKind: 'preparation',
      projectVersionId: PROJECT_VERSION_ID
    },
    preparation
  }
}

function fakeHandles(
  documents: Live2DDocumentService,
  callbacks?: {
    inspect?: (input: PreparationInspectInput, context: PreparationToolContext) => ScriptAuditResult
    observe?: (input: PreparationObserveInput, context: PreparationToolContext) => VisionObserveResult
    generate?: (input: PreparationGenerateInput, context: PreparationToolContext) => ReadyArtGenerationResult
  }
): readonly ToolHandle[] {
  return createPreparationToolHandles({
    documents,
    inspect: callbacks?.inspect ?? (() => scriptAuditResult()),
    observe: callbacks?.observe ?? (() => observeResult()),
    generate: callbacks?.generate ?? (() => generateResult())
  })
}

function specOf(handle: ToolHandle): ToolSpecification<unknown, unknown> {
  const spec = toolSpecOfHandle(handle)
  if (!spec) throw new Error(`missing tool specification for ${handle.id}`)
  return spec
}

function fakeSandbox(): SandboxBackend {
  return {
    async availability() {
      return {
        available: false,
        backend: 'unavailable',
        profileVersion: 'node22-typescript/1',
        reason: 'test host'
      }
    },
    async run() {
      return {
        ok: false,
        code: 'SANDBOX_UNAVAILABLE',
        detail: 'test host',
        durationMs: 0,
        exitCode: null,
        signal: null
      }
    }
  }
}

function runtimeWithDomains(
  domains?: readonly AgentDomainRegistration[]
): ReturnType<typeof createAgentRuntime> {
  const dir = mkdtempSync(join(tmpdir(), 'live2d-preparation-registration-'))
  const db = openDatabase(join(dir, 'registration.sqlite'))
  migrate(db, migrations)
  let bundle: ReturnType<typeof createAgentRuntime>
  try {
    bundle = createAgentRuntime({
      db,
      dataDir: dir,
      services: {
        providerRegistry: {} as unknown as ProviderRegistry,
        providerConnections: {} as unknown as ProviderConnectionService,
        providerInvocations: {} as unknown as ProviderInvocationService,
        assets: {
          openContent(assetId: string) {
            return {
              asset: { id: assetId, mediaType: 'image/png' as const },
              bytes: Buffer.from('pixels')
            }
          }
        } as unknown as AssetService
      },
      clock: { now: () => 1000 },
      sandbox: fakeSandbox(),
      ...(domains === undefined ? {} : { domains })
    })
  } catch (error) {
    db.close()
    throw error
  }
  cleanups.push(async () => {
    await bundle.harness.close()
    db.close()
  })
  return bundle
}

function domainWith(fake: FakeDocuments, handles: readonly ToolHandle[]): AgentDomainRegistration {
  return createLive2DHostDomain({ documents: fake.documents, tools: handles })
}

describe('live2d preparation definitions', () => {
  it('validates four uniquely identified definitions', () => {
    const ids = live2dPreparationDefinitions.map((definition) => definition.id)
    expect(ids).toEqual([
      LIVE2D_PREPARATION_AUDIT_SCRIPT_ID,
      LIVE2D_PREPARATION_AUDIT_MODEL_ID,
      LIVE2D_PREPARATION_PLAN_ID,
      LIVE2D_PREPARATION_READY_ART_ID
    ])
    expect(new Set(ids).size).toBe(live2dPreparationDefinitions.length)
    for (const definition of live2dPreparationDefinitions) {
      expect(definition.version).toBe(LIVE2D_PREPARATION_DEFINITION_VERSION)
      expect(validateAgentDefinition(definition)).toEqual([])
    }
  })

  it('keeps least-privilege tools, proposal schemas and bounded limits', () => {
    expect(live2dPreparationAuditScriptDefinition.executionMode).toBe('tool_workflow')
    expect(live2dPreparationAuditScriptDefinition.allowedTools).toEqual([IMAGE_INSPECT_TOOL_ID])
    expect(live2dPreparationAuditScriptDefinition.proposalSchema).toBe(
      LIVE2D_PREPARATION_AUDIT_PROPOSAL_SCHEMA
    )
    expect(live2dPreparationAuditScriptDefinition.projection).toBeNull()
    expect(live2dPreparationAuditScriptDefinition.limits).toMatchObject({
      maxSteps: 1,
      maxToolCalls: 1,
      maxWallTimeMs: 120_000
    })

    expect(live2dPreparationAuditModelDefinition.executionMode).toBe('model')
    expect(live2dPreparationAuditModelDefinition.allowedTools).toEqual([
      IMAGE_INSPECT_TOOL_ID,
      IMAGE_OBSERVE_TOOL_ID
    ])
    expect(live2dPreparationAuditModelDefinition.proposalSchema).toBe(
      LIVE2D_PREPARATION_AUDIT_PROPOSAL_SCHEMA
    )
    expect(live2dPreparationAuditModelDefinition.ambiguityPolicy).toBe('fail_with_questions')
    expect(live2dPreparationAuditModelDefinition.limits).toMatchObject({
      maxSteps: 4,
      maxToolCalls: 4,
      maxWallTimeMs: 240_000,
      contextBudgetTokens: 64_000
    })
    expect(live2dPreparationAuditModelDefinition.projection).not.toBeNull()

    expect(live2dPreparationPlanDefinition.executionMode).toBe('model')
    expect(live2dPreparationPlanDefinition.allowedTools).toEqual([])
    expect(live2dPreparationPlanDefinition.proposalSchema).toBe(LIVE2D_PREPARATION_PLAN_PROPOSAL_SCHEMA)
    expect(live2dPreparationPlanDefinition.limits).toMatchObject({
      maxSteps: 2,
      maxToolCalls: 0,
      maxWallTimeMs: 180_000
    })
    expect(live2dPreparationPlanDefinition.projection).not.toBeNull()

    expect(live2dPreparationReadyArtDefinition.executionMode).toBe('model')
    expect(live2dPreparationReadyArtDefinition.allowedTools).toEqual([IMAGE_GENERATE_TOOL_ID])
    expect(live2dPreparationReadyArtDefinition.proposalSchema).toBe(
      LIVE2D_PREPARATION_READY_ART_PROPOSAL_SCHEMA
    )
    expect(live2dPreparationReadyArtDefinition.limits).toMatchObject({
      maxSteps: 2,
      maxToolCalls: 1,
      maxWallTimeMs: 300_000
    })
    expect(live2dPreparationReadyArtDefinition.projection).not.toBeNull()
  })

  it('accepts the structured outputs each definition returns', () => {
    expect(live2dPreparationAuditScriptDefinition.outputSchema.safeParse(scriptAuditResult()).success).toBe(
      true
    )
    expect(
      live2dPreparationAuditModelDefinition.outputSchema.safeParse({
        schemaVersion: 'live2d-vision-observation/1',
        checks: [{ id: 'canvas.bounds', status: 'pass', message: '主体完整', confidence: 0.9 }]
      }).success
    ).toBe(true)
    const plan = {
      schemaVersion: 'live2d-preparation-plan/1',
      target: TARGET,
      identityAnchors: ['银色短发', '红色围巾'],
      promptBlocks: [{ id: 'hair.silver', category: 'hair', text: '保持银白短发', locked: true }],
      negativeRules: ['不要拼版', '不要裁切手脚'],
      summary: '正面中性站姿的分层用立绘规格'
    }
    expect(preparationPlanOutputSchema.safeParse(plan).success).toBe(true)
    expect(live2dPreparationPlanDefinition.outputSchema.safeParse(plan).success).toBe(true)
    expect(live2dPreparationReadyArtDefinition.outputSchema.safeParse(generateResult()).success).toBe(true)
  })
})

describe('live2d preparation tools', () => {
  function tools(): { handles: readonly ToolHandle[] } {
    const fake = fakeDocuments()
    return { handles: fakeHandles(fake.documents) }
  }

  it('declares three unique tool ids outside the harness reserved ids', () => {
    const { handles } = tools()
    expect(handles.map((handle) => handle.id)).toEqual([
      IMAGE_INSPECT_TOOL_ID,
      IMAGE_OBSERVE_TOOL_ID,
      IMAGE_GENERATE_TOOL_ID
    ])
    expect(new Set(handles.map((handle) => handle.id)).size).toBe(handles.length)
    for (const handle of handles) {
      expect(handle.version).toBe(LIVE2D_PREPARATION_TOOL_VERSION)
      expect(RESERVED_TOOL_IDS).not.toContain(handle.id)
    }
  })

  it('keeps reads unapproved and gates image generation behind approval', () => {
    const { handles } = tools()
    const inspect = specOf(handles[0]!)
    const observe = specOf(handles[1]!)
    const generate = specOf(handles[2]!)

    expect(inspect).toMatchObject({
      id: IMAGE_INSPECT_TOOL_ID,
      sideEffect: 'read',
      approval: 'never',
      timeoutMs: 120_000,
      maxOutputBytes: 1_048_576,
      concurrency: 'safe',
      scope: { kinds: ['live2dDocument'], requiresBase: true }
    })
    expect(observe).toMatchObject({
      id: IMAGE_OBSERVE_TOOL_ID,
      sideEffect: 'read',
      approval: 'never',
      timeoutMs: 120_000,
      maxOutputBytes: 1_048_576,
      concurrency: 'safe',
      scope: { kinds: ['live2dDocument'], requiresBase: true }
    })
    expect(generate).toMatchObject({
      id: IMAGE_GENERATE_TOOL_ID,
      sideEffect: 'external',
      approval: 'always',
      timeoutMs: 300_000,
      maxOutputBytes: 65_536,
      concurrency: 'exclusive',
      scope: { kinds: ['live2dDocument'], requiresBase: true }
    })
    expect(inspect.inputSchema).toBe(preparationInspectInputSchema)
    expect(inspect.outputSchema).toBe(scriptAuditResultSchema)
    expect(observe.inputSchema).toBe(preparationObserveInputSchema)
    expect(observe.outputSchema).toBe(visionObserveResultSchema)
    expect(generate.inputSchema).toBe(preparationGenerateInputSchema)
    expect(generate.outputSchema).toBe(readyArtGenerationResultSchema)
  })

  it('rejects malformed tool inputs', () => {
    expect(
      preparationInspectInputSchema.safeParse({
        projectVersionId: PROJECT_VERSION_ID,
        subjectAssetId: 'ast_subject'
      }).success
    ).toBe(true)
    expect(preparationInspectInputSchema.safeParse({ projectVersionId: PROJECT_VERSION_ID }).success).toBe(
      false
    )
    expect(
      preparationInspectInputSchema.safeParse({
        projectVersionId: PROJECT_VERSION_ID,
        subjectAssetId: 'ast_subject',
        extra: true
      }).success
    ).toBe(false)
    expect(
      preparationInspectInputSchema.safeParse({
        projectVersionId: 'x'.repeat(65),
        subjectAssetId: 'ast_subject'
      }).success
    ).toBe(false)

    expect(
      preparationObserveInputSchema.safeParse({
        projectVersionId: PROJECT_VERSION_ID,
        subjectAssetId: 'ast_subject',
        cropIds: ['head']
      }).success
    ).toBe(true)
    expect(
      preparationObserveInputSchema.safeParse({
        projectVersionId: PROJECT_VERSION_ID,
        subjectAssetId: 'ast_subject',
        cropIds: []
      }).success
    ).toBe(false)
    expect(
      preparationObserveInputSchema.safeParse({
        projectVersionId: PROJECT_VERSION_ID,
        subjectAssetId: 'ast_subject',
        cropIds: Array.from({ length: 9 }, (_, index) => `crop-${index}`)
      }).success
    ).toBe(false)

    expect(
      preparationGenerateInputSchema.safeParse({
        projectVersionId: PROJECT_VERSION_ID,
        planHash: 'a'.repeat(64),
        count: 2
      }).success
    ).toBe(true)
    expect(
      preparationGenerateInputSchema.safeParse({
        projectVersionId: PROJECT_VERSION_ID,
        planHash: 'a'.repeat(63),
        count: 2
      }).success
    ).toBe(false)
    expect(
      preparationGenerateInputSchema.safeParse({
        projectVersionId: PROJECT_VERSION_ID,
        planHash: 'a'.repeat(64),
        count: 1
      }).success
    ).toBe(false)
    expect(
      preparationGenerateInputSchema.safeParse({
        projectVersionId: PROJECT_VERSION_ID,
        planHash: 'a'.repeat(64),
        count: 5
      }).success
    ).toBe(false)
    expect(
      preparationGenerateInputSchema.safeParse({
        projectVersionId: PROJECT_VERSION_ID,
        planHash: 'a'.repeat(64),
        count: 2,
        extra: true
      }).success
    ).toBe(false)
  })

  it('rejects malformed audit, observation and generation outputs', () => {
    const audit = scriptAuditResult()
    expect(scriptAuditResultSchema.safeParse(audit).success).toBe(true)
    expect(scriptAuditResultSchema.safeParse({ ...audit, checks: audit.checks.slice(0, 11) }).success).toBe(
      false
    )
    expect(
      scriptAuditResultSchema.safeParse({
        ...audit,
        checks: [...audit.checks.slice(0, 11), audit.checks[0]!]
      }).success
    ).toBe(false)
    expect(
      scriptAuditResultSchema.safeParse({
        ...audit,
        foreground: { ...audit.foreground, coverage: 1.5 }
      }).success
    ).toBe(false)
    expect(scriptAuditResultSchema.safeParse({ ...audit, width: 0 }).success).toBe(false)
    expect(scriptAuditResultSchema.safeParse({ ...audit, extra: true }).success).toBe(false)

    const observation = observeResult()
    expect(visionObserveResultSchema.safeParse(observation).success).toBe(true)
    expect(visionObserveResultSchema.safeParse({ ...observation, crops: [] }).success).toBe(false)
    expect(
      visionObserveResultSchema.safeParse({
        ...observation,
        crops: Array.from({ length: 9 }, (_, index) => ({
          cropId: `crop-${index}`,
          assetId: `ast_crop_${index}`,
          width: 64,
          height: 64
        }))
      }).success
    ).toBe(false)
    expect(visionObserveResultSchema.safeParse({ ...observation, summary: 'a'.repeat(2001) }).success).toBe(
      false
    )
    expect(visionObserveResultSchema.safeParse({ ...observation, extra: true }).success).toBe(false)

    const generation = generateResult()
    expect(readyArtGenerationResultSchema.safeParse(generation).success).toBe(true)
    expect(readyArtGenerationResultSchema.safeParse({ ...generation, candidates: [] }).success).toBe(false)
    expect(
      readyArtGenerationResultSchema.safeParse({
        ...generation,
        candidates: Array.from({ length: 5 }, (_, index) => ({
          assetId: `ast_candidate_${index}`,
          width: 512,
          height: 512
        }))
      }).success
    ).toBe(false)
    expect(
      readyArtGenerationResultSchema.safeParse({
        ...generation,
        providerVersion: 'v'.repeat(101)
      }).success
    ).toBe(false)
    expect(readyArtGenerationResultSchema.safeParse({ ...generation, extra: true }).success).toBe(false)
  })
})

describe('live2d preparation runtime registration', () => {
  it('composes preparation definitions and tools next to prompt.reverse', async () => {
    const fake = fakeDocuments()
    const inspect = vi.fn((input: PreparationInspectInput, context: PreparationToolContext) => {
      void input
      void context
      return scriptAuditResult()
    })
    const handles = fakeHandles(fake.documents, {
      inspect,
      observe: () => observeResult(),
      generate: () => generateResult()
    })
    const bundle = runtimeWithDomains([domainWith(fake, handles)])

    expect(bundle.sideEffectOf(IMAGE_INSPECT_TOOL_ID)).toBe('read')
    expect(bundle.sideEffectOf(IMAGE_OBSERVE_TOOL_ID)).toBe('read')
    expect(bundle.sideEffectOf(IMAGE_GENERATE_TOOL_ID)).toBe('external')

    const scriptRun = await bundle.harness.createRun({
      definitionId: LIVE2D_PREPARATION_AUDIT_SCRIPT_ID,
      definitionVersion: LIVE2D_PREPARATION_DEFINITION_VERSION,
      scope: { kind: 'live2dDocument', id: fake.preparation.id },
      context: fake.context,
      provider: null,
      idempotencyKey: 'preparation-script-run'
    })
    expect(scriptRun).toMatchObject({
      definitionId: LIVE2D_PREPARATION_AUDIT_SCRIPT_ID,
      provider: null,
      baseHashes: { live2dDocument: CONTENT_HASH }
    })
    const scriptSettled = await bundle.harness.awaitTerminal(scriptRun.id)
    expect(scriptSettled.status).toBe('completed')
    expect(scriptSettled.output).toMatchObject({
      kind: 'proposal',
      proposalSchema: LIVE2D_PREPARATION_AUDIT_PROPOSAL_SCHEMA,
      payload: { schemaVersion: 'live2d-script-audit/1' }
    })
    expect(inspect).toHaveBeenCalledWith(
      { projectVersionId: PROJECT_VERSION_ID, subjectAssetId: 'ast_subject' },
      { runId: scriptRun.id }
    )

    const modelRuns = []
    for (const definitionId of [
      LIVE2D_PREPARATION_AUDIT_MODEL_ID,
      LIVE2D_PREPARATION_PLAN_ID,
      LIVE2D_PREPARATION_READY_ART_ID
    ]) {
      const run = await bundle.harness.createRun({
        definitionId,
        definitionVersion: LIVE2D_PREPARATION_DEFINITION_VERSION,
        scope: { kind: 'live2dDocument', id: fake.preparation.id },
        context: fake.context,
        provider: { connectionId: 'conn_test', modelId: 'model_test' },
        idempotencyKey: `preparation-${definitionId}`
      })
      expect(run.definitionId).toBe(definitionId)
      expect(run.provider).toEqual({ connectionId: 'conn_test', modelId: 'model_test' })
      modelRuns.push(run)
    }
    for (const run of modelRuns) await bundle.harness.interrupt(run.id)

    const reverseRun = await bundle.harness.createRun({
      definitionId: 'prompt.reverse',
      definitionVersion: '1.0.0',
      scope: { kind: 'artProject', id: 'artProject_registration' },
      context: {},
      provider: { connectionId: 'conn_test', modelId: 'model_test' },
      idempotencyKey: 'prompt-reverse-registration'
    })
    expect(reverseRun.definitionId).toBe('prompt.reverse')
    await bundle.harness.interrupt(reverseRun.id)
  })

  it('rejects a definition identity registered twice at assembly', () => {
    const fake = fakeDocuments()
    const first = domainWith(fake, fakeHandles(fake.documents))
    const second: AgentDomainRegistration = {
      ...createLive2DHostDomain({ documents: fake.documents, tools: [] }),
      scopeKind: 'live2dDocumentShadow'
    }
    expect(() => runtimeWithDomains([first, second])).toThrow(
      `duplicate agent definition: ${LIVE2D_PREPARATION_AUDIT_SCRIPT_ID}@${LIVE2D_PREPARATION_DEFINITION_VERSION}`
    )
  })

  it('derives the script workflow input from the frozen preparation document', () => {
    const fake = fakeDocuments()
    const snapshot = {
      schemaVersion: 'live2d-document-snapshot/1',
      projectVersionId: PROJECT_VERSION_ID,
      documentId: fake.preparation.id,
      documentKind: 'preparation',
      documents: {
        preparation: { ...fake.preparation, state: { subjectAssetId: 'ast_frozen' } },
        layers: documentDto('l2ddoc_layers', 'layers', {}),
        rig: documentDto('l2ddoc_rig', 'rig', {})
      }
    }
    expect(preparationAuditScriptInput(snapshot)).toEqual({
      projectVersionId: PROJECT_VERSION_ID,
      subjectAssetId: 'ast_frozen'
    })
    const step = live2dPreparationAuditScriptDefinition.toolWorkflow?.[0]
    expect(step?.toolId).toBe(IMAGE_INSPECT_TOOL_ID)
    if (!step || !('inputFromSnapshot' in step)) {
      throw new Error('script workflow must derive its input from the frozen snapshot')
    }
    expect(step.inputFromSnapshot(snapshot)).toEqual({
      projectVersionId: PROJECT_VERSION_ID,
      subjectAssetId: 'ast_frozen'
    })
    const missing = {
      ...snapshot,
      documents: {
        ...snapshot.documents,
        preparation: { ...fake.preparation, state: {} }
      }
    }
    expect(() => preparationAuditScriptInput(missing)).toThrow(/subjectAssetId/)
  })
})

describe('live2d preparation tool scope', () => {
  it('resolves the current live2d document hash from a seeded document', async () => {
    const ctx = await createTestApp()
    try {
      const seed = await seedLive2DM0(ctx)
      const documents = ctx.services.live2dDocuments
      const handles = fakeHandles(documents, {
        inspect: () => {
          throw new Error('inspect is not used by scope resolution')
        },
        observe: () => {
          throw new Error('observe is not used by scope resolution')
        },
        generate: () => {
          throw new Error('generate is not used by scope resolution')
        }
      })
      const preparation = documents.get(seed.documentIds.preparation)
      const runScope = { kind: 'live2dDocument', id: preparation.id }

      for (const handle of handles) {
        const scope = specOf(handle).scope
        if (!scope) throw new Error(`${handle.id} must declare a scope`)
        const binding = await scope.resolveBinding(
          { projectVersionId: seed.live2dProjectVersionId, subjectAssetId: 'ast_subject' },
          { run: { id: newId('agentRun'), scope: runScope } }
        )
        expect(binding.rootScope).toEqual(runScope)
        expect(binding.resource).toEqual({
          kind: 'live2dDocument',
          id: preparation.id,
          baseHash: preparation.contentHash
        })
        expect(binding.resource.baseHash).toBe(documents.get(preparation.id).contentHash)
      }

      const scope = specOf(handles[0]!).scope
      if (!scope) throw new Error('inspect must declare a scope')
      await expect(
        scope.resolveBinding(
          {},
          { run: { id: 'arun_scope', scope: { kind: 'artProject', id: 'artProject_1' } } }
        )
      ).rejects.toThrow(/live2dDocument/)
      await expect(
        scope.resolveBinding(
          {},
          {
            run: {
              id: 'arun_scope',
              scope: { kind: 'live2dDocument', id: 'l2ddoc_missing' }
            }
          }
        )
      ).rejects.toThrow()
    } finally {
      await ctx.close()
    }
  })
})
