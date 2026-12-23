import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  LIVE2D_BOARD_PROMPT_SCHEMA,
  SUITABILITY_CHECK_IDS,
  newId,
  type Live2DDocumentDto,
  type TargetRequirements
} from '@agent2live/contracts'
import {
  AGENT_TOOL_CONTRACT_OUTPUT_LIMIT,
  toolSpecOfHandle,
  validateAgentDefinition,
  type AgentDefinition,
  type ContextSection,
  type SandboxBackend,
  type ToolHandle,
  type ToolScope,
  type ToolSpecification,
  type NonPipelineAgentDefinition
} from '@agent2live/agent-runtime'
import { openDatabase } from '../../../src/platform/db/client'
import { migrate } from '../../../src/platform/db/migrate'
import {
  createLive2DHostDomain,
  type AgentDomainRegistration
} from '../../../src/domains/live2d/agent-domain'
import { ARTWORK_AGENT_SCOPE, artworkAgentDefinitions } from '../../../src/domains/artwork'
import type { Live2DDocumentService } from '../../../src/domains/live2d/documents'
import type { AssetService } from '../../../src/platform/services/assets'
import type { ProviderConnectionService } from '../../../src/domains/provider'
import type { ProviderInvocationService } from '../../../src/domains/provider'
import type { ProviderRegistry } from '../../../src/domains/provider'
import { createAgentRuntime } from '../../../src/application/agent/adapter'
import {
  LIVE2D_BOARD_GENERATE_AGENT_ID,
  LIVE2D_BOARD_PROMPT_AGENT_ID,
  LIVE2D_PREPARATION_AUDIT_MODEL_ID,
  LIVE2D_PREPARATION_AUDIT_PROPOSAL_SCHEMA,
  LIVE2D_PREPARATION_AUDIT_SCRIPT_ID,
  LIVE2D_PREPARATION_DEFINITION_VERSION,
  LIVE2D_PREPARATION_PLAN_ID,
  LIVE2D_PREPARATION_PLAN_PROPOSAL_SCHEMA,
  LIVE2D_PREPARATION_READY_ART_ID,
  LIVE2D_PREPARATION_READY_ART_PROPOSAL_SCHEMA,
  live2dBoardGenerateDefinition,
  live2dBoardPromptDefinition,
  live2dPreparationAuditModelDefinition,
  live2dPreparationAuditScriptDefinition,
  live2dPreparationAgentDefinitions,
  live2dPreparationPlanDefinition,
  live2dPreparationReadyArtDefinition,
  preparationAuditScriptInput,
  preparationPlanOutputSchema,
  preparationSubjectAssetId,
  type Live2DPreparationSnapshot
} from '../../../src/domains/live2d/preparation/agent-definitions'
import {
  LIVE2D_BOARD_GENERATE_TOOL_ID,
  IMAGE_GENERATE_TOOL_ID,
  IMAGE_INSPECT_TOOL_ID,
  IMAGE_OBSERVE_TOOL_ID,
  LIVE2D_PREPARATION_AGENT_TOOL_VERSION,
  createPreparationBoardToolHandles,
  createPreparationToolHandles,
  live2dBoardGenerateInputSchema,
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
} from '../../../src/domains/live2d/preparation/agent-tools'
import { createTestApp } from '../../helpers/app'
import { seedLive2DM0 } from '../../helpers/seed-live2d-m0'

const migrations = fileURLToPath(new URL('../../../migrations', import.meta.url))

const PROJECT_VERSION_ID = 'l2dpv_registration'
const CONTENT_HASH = 'a'.repeat(64)
const CHANGED_HASH = 'c'.repeat(64)
const SOURCE_ARTWORK_ASSET_ID = 'ast_source_artwork'
const SUBJECT_ASSET_ID = 'ast_subject'
const LAYER_READY_ASSET_ID = 'ast_layer_ready'
const AUDIT_SUBJECT_ASSET_ID = 'ast_audit_subject'
const PLAN_HASH = 'b'.repeat(64)
const SENTINEL_DOCUMENT_BODY = 'SENTINEL_DOCUMENT_BODY'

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
  'agent.ask_user'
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
    candidates: [
      { assetId: 'ast_ready_art_1', width: 1024, height: 1536 },
      { assetId: 'ast_ready_art_2', width: 1024, height: 1536 }
    ],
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
  context: {
    documentId: string
    documentKind: string
    projectVersionId: string
    subjectAssetId: string
  }
  preparation: Live2DDocumentDto
}

function fakeDocuments(): FakeDocuments {
  const preparation = documentDto('l2ddoc_preparation', 'preparation', {
    subjectAssetId: SUBJECT_ASSET_ID,
    auditSubjectAssetId: AUDIT_SUBJECT_ASSET_ID,
    layerReadyArtAssetId: LAYER_READY_ASSET_ID,
    target: TARGET,
    planHash: PLAN_HASH,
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
      projectVersionId: PROJECT_VERSION_ID,
      subjectAssetId: AUDIT_SUBJECT_ASSET_ID
    },
    preparation
  }
}

/** 第一次读取构成快照基底，之后的读取模拟文档在 run 创建后被改写。 */
function rotatingHashDocuments(): FakeDocuments {
  const base = fakeDocuments()
  const preparation = base.preparation
  const layers = documentDto('l2ddoc_layers', 'layers', {})
  const rig = documentDto('l2ddoc_rig', 'rig', {})
  const byId = new Map([preparation, layers, rig].map((document) => [document.id, document]))
  let reads = 0
  const documents = {
    get(documentId: string) {
      const document = byId.get(documentId)
      if (!document) throw new Error(`missing live2d document ${documentId}`)
      reads += 1
      return { ...document, contentHash: reads === 1 ? CONTENT_HASH : CHANGED_HASH }
    },
    listVersionDocuments() {
      return [preparation, layers, rig]
    }
  }
  return { ...base, documents: documents as unknown as Live2DDocumentService }
}

function fakeHandles(
  documents: Live2DDocumentService,
  callbacks?: {
    inspect?: (input: PreparationInspectInput, context: PreparationToolContext) => ScriptAuditResult
    observe?: (input: PreparationObserveInput, context: PreparationToolContext) => VisionObserveResult
    generate?: (input: PreparationGenerateInput, context: PreparationToolContext) => ReadyArtGenerationResult
  },
  sourceArtworkAssetId: (projectVersionId: string) => string = () => SOURCE_ARTWORK_ASSET_ID
): readonly ToolHandle[] {
  return createPreparationToolHandles({
    documents,
    sourceArtworkAssetId,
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

function scopeOf(handle: ToolHandle): ToolScope {
  const scope = specOf(handle).scope
  if (!scope) throw new Error(`${handle.id} must declare a scope`)
  return scope
}

function snapshotFor(
  state: Record<string, unknown>,
  subjectAssetId: string | null = null
): Live2DPreparationSnapshot {
  return {
    schemaVersion: 'live2d-document-snapshot/1',
    projectVersionId: PROJECT_VERSION_ID,
    documentId: 'l2ddoc_preparation',
    documentKind: 'preparation',
    subjectAssetId,
    documents: {
      preparation: documentDto('l2ddoc_preparation', 'preparation', state),
      layers: documentDto('l2ddoc_layers', 'layers', { body: SENTINEL_DOCUMENT_BODY }),
      rig: documentDto('l2ddoc_rig', 'rig', { body: SENTINEL_DOCUMENT_BODY })
    }
  }
}

function projectSections(definition: NonPipelineAgentDefinition, snapshot: unknown): ContextSection[] {
  if (!definition.projection) throw new Error(`${definition.id} has no projection`)
  return definition.projection.project({ snapshot, steers: [], injected: [] })
}

function runContextOf(documentId = 'l2ddoc_preparation'): {
  run: { id: string; scope: { kind: string; id: string } }
} {
  return {
    run: {
      id: newId('agentRun'),
      scope: { kind: 'live2dDocument', id: documentId }
    }
  }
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

/** 立绘域替身：定义取真实定义，快照与基底留空，只用于验证跨域共存。 */
function artworkDomainStub(): AgentDomainRegistration {
  return {
    scopeKind: ARTWORK_AGENT_SCOPE,
    definitions: artworkAgentDefinitions,
    tools: [],
    resolveSnapshot: async () => ({ snapshot: {}, baseHashes: {} }),
    verifyBase: async () => []
  }
}

const PREPARATION_TOOLS = ['artifact.read', 'web.search', 'web.fetch']

function expectTools(definition: { allowedTools: readonly string[] }, tools: readonly string[]) {
  expect(definition.allowedTools).toEqual([...tools])
}

describe('live2d preparation definitions', () => {
  it('validates the active and legacy definitions with unique identities', () => {
    const ids = live2dPreparationAgentDefinitions.map((definition) => definition.id)
    expect(ids).toEqual([
      LIVE2D_PREPARATION_AUDIT_SCRIPT_ID,
      LIVE2D_PREPARATION_AUDIT_MODEL_ID,
      LIVE2D_PREPARATION_PLAN_ID,
      LIVE2D_PREPARATION_READY_ART_ID,
      LIVE2D_BOARD_PROMPT_AGENT_ID,
      LIVE2D_BOARD_GENERATE_AGENT_ID
    ])
    expect(new Set(ids).size).toBe(live2dPreparationAgentDefinitions.length)
    for (const definition of live2dPreparationAgentDefinitions) {
      expect(definition.version).toBe(LIVE2D_PREPARATION_DEFINITION_VERSION)
      expect(validateAgentDefinition(definition)).toEqual([])
    }
  })

  it('registers a full-prompt model agent and a one-image generation workflow', () => {
    expect(live2dBoardPromptDefinition.kind).toBe('single')
    expectTools(live2dBoardPromptDefinition, PREPARATION_TOOLS)
    expect(live2dBoardPromptDefinition.proposalSchema).toBe(LIVE2D_BOARD_PROMPT_SCHEMA)
    expect(live2dBoardPromptDefinition.projection).not.toBeNull()

    expect(live2dBoardGenerateDefinition.kind).toBe('workflow')
    expectTools(live2dBoardGenerateDefinition, [LIVE2D_BOARD_GENERATE_TOOL_ID, ...PREPARATION_TOOLS])
    expect(live2dBoardGenerateDefinition.projection).not.toBeNull()
    expect(live2dBoardGenerateDefinition.toolWorkflow).toHaveLength(1)
    const step = live2dBoardGenerateDefinition.toolWorkflow?.[0]
    expect(step && 'inputFromSnapshot' in step).toBe(true)
    if (!step || !('inputFromSnapshot' in step)) throw new Error('expected snapshot input')
    expect(
      step.inputFromSnapshot({
        projectVersionId: PROJECT_VERSION_ID,
        boardPromptHash: PLAN_HASH,
        generationSeq: 7
      })
    ).toEqual({
      projectVersionId: PROJECT_VERSION_ID,
      boardPromptHash: PLAN_HASH,
      generationSeq: 7
    })
    expect(
      live2dBoardPromptDefinition.outputSchema.safeParse({
        schemaVersion: 'live2d-board-prompt/1',
        prompt: '单角色正面主视图'
      }).success
    ).toBe(true)
  })

  it('keeps least-privilege tools, proposal schemas and bounded limits', () => {
    expect(live2dPreparationAuditScriptDefinition.kind).toBe('workflow')
    expectTools(live2dPreparationAuditScriptDefinition, [IMAGE_INSPECT_TOOL_ID, ...PREPARATION_TOOLS])
    expect(live2dPreparationAuditScriptDefinition.proposalSchema).toBe(
      LIVE2D_PREPARATION_AUDIT_PROPOSAL_SCHEMA
    )
    expect(live2dPreparationAuditScriptDefinition.projection).toBeNull()
    expect(live2dPreparationAuditScriptDefinition.limits).toEqual({})
    expect(live2dPreparationAuditModelDefinition.kind).toBe('single')
    expectTools(live2dPreparationAuditModelDefinition, [
      IMAGE_INSPECT_TOOL_ID,
      IMAGE_OBSERVE_TOOL_ID,
      ...PREPARATION_TOOLS
    ])
    expect(live2dPreparationAuditModelDefinition.proposalSchema).toBe(
      LIVE2D_PREPARATION_AUDIT_PROPOSAL_SCHEMA
    )
    expect(live2dPreparationAuditModelDefinition.ambiguityHandling).toBe('fail_with_questions')
    expect(live2dPreparationAuditModelDefinition.limits).toEqual({})
    expect(live2dPreparationAuditModelDefinition.limits).not.toHaveProperty('contextBudgetTokens')
    expect(live2dPreparationAuditModelDefinition.projection).not.toBeNull()

    expect(live2dPreparationPlanDefinition.kind).toBe('single')
    expectTools(live2dPreparationPlanDefinition, PREPARATION_TOOLS)
    expect(live2dPreparationPlanDefinition.proposalSchema).toBe(LIVE2D_PREPARATION_PLAN_PROPOSAL_SCHEMA)
    expect(live2dPreparationPlanDefinition.limits).toEqual({})
    expect(live2dPreparationPlanDefinition.projection).not.toBeNull()

    expect(live2dPreparationReadyArtDefinition.kind).toBe('single')
    expectTools(live2dPreparationReadyArtDefinition, [IMAGE_GENERATE_TOOL_ID, ...PREPARATION_TOOLS])
    expect(live2dPreparationReadyArtDefinition.proposalSchema).toBe(
      LIVE2D_PREPARATION_READY_ART_PROPOSAL_SCHEMA
    )
    expect(live2dPreparationReadyArtDefinition.limits).toEqual({})
    expect(live2dPreparationReadyArtDefinition.limits).not.toHaveProperty('approvalTimeoutMs')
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
    const duplicateBlocks = {
      ...plan,
      promptBlocks: [
        { id: 'hair.silver', category: 'hair', text: '保持银白短发', locked: true },
        { id: 'hair.silver', category: 'hair', text: '改成金色短发', locked: false }
      ]
    }
    expect(preparationPlanOutputSchema.safeParse(duplicateBlocks).success).toBe(false)
    expect(live2dPreparationReadyArtDefinition.outputSchema.safeParse(generateResult()).success).toBe(true)
  })
})

describe('live2d preparation projections', () => {
  it('samples the run subject image instead of the mutable document subject', () => {
    const sections = projectSections(
      live2dPreparationAuditModelDefinition,
      snapshotFor(
        {
          subjectAssetId: SUBJECT_ASSET_ID,
          target: TARGET,
          body: SENTINEL_DOCUMENT_BODY
        },
        AUDIT_SUBJECT_ASSET_ID
      )
    )

    expect(sections.map((section) => section.id)).toEqual(['target', 'preparation', 'subject'])
    expect(sections.find((section) => section.id === 'target')?.text).toContain('bodyRange=full_body')
    const sampled = sections.filter((section) => section.kind === 'sampled')
    expect(sampled).toHaveLength(1)
    expect(sampled[0]?.media).toEqual([{ assetId: AUDIT_SUBJECT_ASSET_ID, mimeType: 'image/png' }])
    expect(JSON.stringify(sections)).not.toContain(SENTINEL_DOCUMENT_BODY)
  })

  it('keeps the plan projection on target and preparation summaries without audit pointer state', () => {
    const sections = projectSections(
      live2dPreparationPlanDefinition,
      snapshotFor({
        target: TARGET,
        audit: {
          auditId: 'l2da_1',
          status: 'preview_ready',
          overall: 'warning',
          summary: '白色背景风险'
        },
        body: SENTINEL_DOCUMENT_BODY
      })
    )

    expect(sections.map((section) => section.id)).toEqual(['target', 'preparation'])
    const serialized = JSON.stringify(sections)
    expect(serialized).not.toContain('l2da_1')
    expect(serialized).not.toContain('白色背景风险')
    expect(serialized).not.toContain(SENTINEL_DOCUMENT_BODY)
  })

  it('carries the frozen plan hash and identity anchors into the ready-art projection', () => {
    const sections = projectSections(
      live2dPreparationReadyArtDefinition,
      snapshotFor({
        subjectAssetId: SUBJECT_ASSET_ID,
        planHash: PLAN_HASH,
        identityAnchors: ['银色短发', '红色围巾']
      })
    )

    const plan = sections.find((section) => section.id === 'plan')?.text ?? ''
    expect(plan).toContain(PLAN_HASH)
    expect(plan).toContain('银色短发')
    expect(plan).toContain('红色围巾')
    expect(sections.filter((section) => section.kind === 'sampled')).toHaveLength(1)
  })

  it('fails clearly for malformed snapshots', () => {
    expect(() => projectSections(live2dPreparationAuditModelDefinition, {})).toThrow(/documents\.preparation/)
    expect(() =>
      projectSections(live2dPreparationPlanDefinition, {
        projectVersionId: PROJECT_VERSION_ID,
        documents: { preparation: null }
      })
    ).toThrow(/documents\.preparation/)
    expect(() => projectSections(live2dPreparationReadyArtDefinition, null)).toThrow(/documents\.preparation/)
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
      expect(handle.version).toBe(LIVE2D_PREPARATION_AGENT_TOOL_VERSION)
      expect(RESERVED_TOOL_IDS).not.toContain(handle.id)
    }
  })

  it('keeps preparation tools user-authorized without per-call approval', () => {
    const { handles } = tools()
    const inspect = specOf(handles[0]!)
    const observe = specOf(handles[1]!)
    const generate = specOf(handles[2]!)

    expect(inspect).toMatchObject({
      id: IMAGE_INSPECT_TOOL_ID,
      sideEffect: 'read',
      approval: 'never',
      timeoutMs: 120_000,
      maxOutputBytes: AGENT_TOOL_CONTRACT_OUTPUT_LIMIT,
      concurrency: 'safe',
      scope: { kinds: ['live2dDocument'], requiresBase: true }
    })
    expect(observe).toMatchObject({
      id: IMAGE_OBSERVE_TOOL_ID,
      sideEffect: 'read',
      approval: 'never',
      timeoutMs: 120_000,
      maxOutputBytes: AGENT_TOOL_CONTRACT_OUTPUT_LIMIT,
      concurrency: 'safe',
      scope: { kinds: ['live2dDocument'], requiresBase: true }
    })
    expect(generate).toMatchObject({
      id: IMAGE_GENERATE_TOOL_ID,
      sideEffect: 'external',
      approval: 'never',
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
        planHash: 'a'.repeat(64)
      })
    ).toMatchObject({ success: true, data: { count: 1 } })
    expect(
      preparationGenerateInputSchema.safeParse({
        projectVersionId: PROJECT_VERSION_ID,
        planHash: 'a'.repeat(64),
        count: 1
      }).success
    ).toBe(true)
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
        candidates: generation.candidates.slice(0, 1)
      }).success
    ).toBe(true)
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
        providerVersion: ''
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
    const bundle = runtimeWithDomains([domainWith(fake, handles), artworkDomainStub()])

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
    const inspectCall = inspect.mock.calls[0]
    expect(inspectCall?.[0]).toEqual({
      projectVersionId: PROJECT_VERSION_ID,
      subjectAssetId: AUDIT_SUBJECT_ASSET_ID
    })
    expect(inspectCall?.[1]?.runId).toBe(scriptRun.id)
    expect(inspectCall?.[1]?.signal).toBeInstanceOf(AbortSignal)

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
      definitionId: 'artwork.prompt.reverse',
      definitionVersion: '1.0.0',
      scope: { kind: 'artProject', id: 'artProject_registration' },
      context: {},
      provider: { connectionId: 'conn_test', modelId: 'model_test' },
      idempotencyKey: 'prompt-reverse-registration'
    })
    expect(reverseRun.definitionId).toBe('artwork.prompt.reverse')
    await bundle.harness.interrupt(reverseRun.id)
  })

  it('denies a tool when the bound document hash changes after run creation', async () => {
    const fake = rotatingHashDocuments()
    const inspect = vi.fn(() => scriptAuditResult())
    const bundle = runtimeWithDomains([domainWith(fake, fakeHandles(fake.documents, { inspect }))])

    const run = await bundle.harness.createRun({
      definitionId: LIVE2D_PREPARATION_AUDIT_SCRIPT_ID,
      definitionVersion: LIVE2D_PREPARATION_DEFINITION_VERSION,
      scope: { kind: 'live2dDocument', id: fake.preparation.id },
      context: fake.context,
      provider: null,
      idempotencyKey: 'preparation-base-mismatch'
    })
    const settled = await bundle.harness.awaitTerminal(run.id)

    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('TOOL_BASE_MISMATCH')
    expect(inspect).not.toHaveBeenCalled()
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

  it('derives the script workflow input from the run subject, not the mutable document state', () => {
    const fake = fakeDocuments()
    const snapshot = {
      schemaVersion: 'live2d-document-snapshot/1',
      projectVersionId: PROJECT_VERSION_ID,
      documentId: fake.preparation.id,
      documentKind: 'preparation',
      subjectAssetId: 'ast_run_subject',
      documents: {
        preparation: {
          ...fake.preparation,
          state: {
            subjectAssetId: 'ast_state_subject',
            auditSubjectAssetId: 'ast_state_audit',
            layerReadyArtAssetId: 'ast_state_layer'
          }
        },
        layers: documentDto('l2ddoc_layers', 'layers', {}),
        rig: documentDto('l2ddoc_rig', 'rig', {})
      }
    }
    expect(preparationAuditScriptInput(snapshot)).toEqual({
      projectVersionId: PROJECT_VERSION_ID,
      subjectAssetId: 'ast_run_subject'
    })
    const step = live2dPreparationAuditScriptDefinition.toolWorkflow?.[0]
    expect(step?.toolId).toBe(IMAGE_INSPECT_TOOL_ID)
    if (!step || !('inputFromSnapshot' in step)) {
      throw new Error('script workflow must derive its input from the frozen snapshot')
    }
    expect(step.inputFromSnapshot(snapshot)).toEqual({
      projectVersionId: PROJECT_VERSION_ID,
      subjectAssetId: 'ast_run_subject'
    })
    expect(preparationSubjectAssetId(snapshot)).toBe('ast_run_subject')
    const missing = { ...snapshot, subjectAssetId: null }
    expect(() => preparationAuditScriptInput(missing)).toThrow(
      'live2d preparation snapshot is missing subjectAssetId'
    )
  })
})

describe('live2d character board generation tool', () => {
  it('binds the current frozen prompt hash and rejects stale or foreign documents', async () => {
    const preparation = documentDto('l2ddoc_board', 'preparation', {
      boardPrompt: '单角色正面主视图',
      boardPromptHash: PLAN_HASH,
      source: { kind: 'art_version', assetId: SOURCE_ARTWORK_ASSET_ID }
    })
    const documents = {
      get() {
        return preparation
      },
      listVersionDocuments() {
        return [preparation]
      }
    } as unknown as Live2DDocumentService
    const handle = createPreparationBoardToolHandles({
      documents,
      generate: async () => ({
        schemaVersion: 'live2d-board-generation/1',
        assetId: 'ast_board',
        width: 1024,
        height: 1536,
        boardReferenceAssets: [],
        promptHash: PLAN_HASH,
        generationSeq: 4,
        providerVersion: 'mock-image/1'
      })
    })[0]!

    expect(toolSpecOfHandle(handle)).toMatchObject({
      id: LIVE2D_BOARD_GENERATE_TOOL_ID,
      sideEffect: 'external'
    })
    const scope = scopeOf(handle)
    const context = {
      run: { id: 'arun_board', scope: { kind: 'live2dDocument', id: preparation.id } }
    }
    await expect(
      scope.resolveBinding(
        {
          projectVersionId: PROJECT_VERSION_ID,
          boardPromptHash: PLAN_HASH,
          generationSeq: 4
        },
        context
      )
    ).resolves.toMatchObject({
      rootScope: context.run.scope,
      resource: { kind: 'live2dDocument', id: preparation.id }
    })
    await expect(
      scope.resolveBinding(
        {
          projectVersionId: PROJECT_VERSION_ID,
          boardPromptHash: CHANGED_HASH,
          generationSeq: 4
        },
        context
      )
    ).rejects.toThrow(/boardPromptHash/)
    await expect(
      scope.resolveBinding(
        {
          projectVersionId: 'l2dpv_other',
          boardPromptHash: PLAN_HASH,
          generationSeq: 4
        },
        context
      )
    ).rejects.toThrow(/projectVersionId/)
    expect(
      live2dBoardGenerateInputSchema.safeParse({
        projectVersionId: PROJECT_VERSION_ID,
        boardPromptHash: PLAN_HASH,
        generationSeq: 0
      }).success
    ).toBe(false)
  })
})

describe('live2d preparation tool scope', () => {
  it('resolves the current live2d document hash from a seeded document', async () => {
    const ctx = await createTestApp()
    try {
      const seed = await seedLive2DM0(ctx)
      const documents = ctx.services.live2dDocuments
      const sourceArtworkAssetId = seed.primaryArtworkAssetId
      const handles = fakeHandles(
        documents,
        {
          inspect: () => {
            throw new Error('inspect is not used by scope resolution')
          },
          observe: () => {
            throw new Error('observe is not used by scope resolution')
          },
          generate: () => {
            throw new Error('generate is not used by scope resolution')
          }
        },
        () => sourceArtworkAssetId
      )
      const preparation = documents.get(seed.documentIds.preparation)
      const runScope = { kind: 'live2dDocument', id: preparation.id }
      const context = { run: { id: newId('agentRun'), scope: runScope } }

      for (const handle of [handles[0]!, handles[1]!]) {
        const input =
          handle.id === IMAGE_INSPECT_TOOL_ID
            ? { projectVersionId: seed.live2dProjectVersionId, subjectAssetId: sourceArtworkAssetId }
            : {
                projectVersionId: seed.live2dProjectVersionId,
                subjectAssetId: sourceArtworkAssetId,
                cropIds: ['head']
              }
        const binding = await scopeOf(handle).resolveBinding(input, context)
        expect(binding.rootScope).toEqual(runScope)
        expect(binding.resource).toEqual({
          kind: 'live2dDocument',
          id: preparation.id,
          baseHash: preparation.contentHash
        })
        expect(binding.resource.baseHash).toBe(documents.get(preparation.id).contentHash)
      }
      const withPlan = documents.patch(
        preparation.id,
        { state: { ...preparation.state, planHash: PLAN_HASH } },
        preparation.rowVersion,
        { requestId: 'scope-plan', traceId: 'scope-plan' }
      )
      const generateBinding = await scopeOf(handles[2]!).resolveBinding(
        { projectVersionId: seed.live2dProjectVersionId, planHash: PLAN_HASH, count: 2 },
        context
      )
      expect(generateBinding.rootScope).toEqual(runScope)
      expect(generateBinding.resource.baseHash).toBe(withPlan.contentHash)

      const inspectScope = scopeOf(handles[0]!)
      await expect(
        inspectScope.resolveBinding(
          { projectVersionId: seed.live2dProjectVersionId, subjectAssetId: 'ast_foreign' },
          context
        )
      ).rejects.toThrow(/subjectAssetId/)
      await expect(
        inspectScope.resolveBinding(
          { projectVersionId: seed.live2dProjectVersionId, subjectAssetId: sourceArtworkAssetId },
          { run: { id: 'arun_scope', scope: { kind: 'artProject', id: 'artProject_1' } } }
        )
      ).rejects.toThrow(/live2dDocument/)
      await expect(
        inspectScope.resolveBinding(
          { projectVersionId: seed.live2dProjectVersionId, subjectAssetId: sourceArtworkAssetId },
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

  it('rejects model-supplied ids outside the bound preparation document', async () => {
    const fake = fakeDocuments()
    const handles = fakeHandles(fake.documents)
    const context = runContextOf(fake.preparation.id)
    const inspectScope = scopeOf(handles[0]!)
    const observeScope = scopeOf(handles[1]!)
    const generateScope = scopeOf(handles[2]!)

    for (const subjectAssetId of [
      SUBJECT_ASSET_ID,
      AUDIT_SUBJECT_ASSET_ID,
      LAYER_READY_ASSET_ID,
      SOURCE_ARTWORK_ASSET_ID
    ]) {
      await expect(
        inspectScope.resolveBinding({ projectVersionId: PROJECT_VERSION_ID, subjectAssetId }, context)
      ).resolves.toMatchObject({ resource: { baseHash: CONTENT_HASH } })
      await expect(
        observeScope.resolveBinding(
          { projectVersionId: PROJECT_VERSION_ID, subjectAssetId, cropIds: ['head'] },
          context
        )
      ).resolves.toMatchObject({ resource: { baseHash: CONTENT_HASH } })
    }
    await expect(
      inspectScope.resolveBinding(
        { projectVersionId: PROJECT_VERSION_ID, subjectAssetId: 'ast_foreign' },
        context
      )
    ).rejects.toThrow(/subjectAssetId/)
    await expect(
      observeScope.resolveBinding(
        { projectVersionId: PROJECT_VERSION_ID, subjectAssetId: 'ast_foreign', cropIds: ['head'] },
        context
      )
    ).rejects.toThrow(/subjectAssetId/)
    await expect(
      inspectScope.resolveBinding(
        { projectVersionId: 'l2dpv_other', subjectAssetId: SUBJECT_ASSET_ID },
        context
      )
    ).rejects.toThrow(/projectVersionId/)
    await expect(
      generateScope.resolveBinding(
        { projectVersionId: PROJECT_VERSION_ID, planHash: 'c'.repeat(64), count: 2 },
        context
      )
    ).rejects.toThrow(/planHash/)
    await expect(
      generateScope.resolveBinding(
        { projectVersionId: PROJECT_VERSION_ID, planHash: PLAN_HASH, count: 2 },
        context
      )
    ).resolves.toMatchObject({ rootScope: context.run.scope })

    const noPlanDocument = documentDto('l2ddoc_no_plan', 'preparation', {
      subjectAssetId: SUBJECT_ASSET_ID
    })
    const noPlanDocuments = {
      get() {
        return noPlanDocument
      },
      listVersionDocuments() {
        return [noPlanDocument]
      }
    } as unknown as Live2DDocumentService
    await expect(
      scopeOf(fakeHandles(noPlanDocuments)[2]!).resolveBinding(
        { projectVersionId: PROJECT_VERSION_ID, planHash: 'd'.repeat(64), count: 2 },
        runContextOf(noPlanDocument.id)
      )
    ).rejects.toThrow(/planHash/)

    for (const kind of ['layers', 'rig'] as const) {
      const document = documentDto(`l2ddoc_wrong_${kind}`, kind, {
        subjectAssetId: SUBJECT_ASSET_ID
      })
      const wrongDocuments = {
        get() {
          return document
        },
        listVersionDocuments() {
          return [fake.preparation, document, document]
        }
      } as unknown as Live2DDocumentService
      await expect(
        scopeOf(fakeHandles(wrongDocuments)[0]!).resolveBinding(
          { projectVersionId: PROJECT_VERSION_ID, subjectAssetId: SUBJECT_ASSET_ID },
          runContextOf(document.id)
        )
      ).rejects.toThrow(/preparation document/)
    }
  })
})
