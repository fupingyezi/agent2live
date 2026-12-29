import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  LIVE2D_BOARD_GENERATION_SCHEMA,
  LIVE2D_BOARD_PROMPT_SCHEMA,
  newId,
  type Live2DBoardGeneration,
  type Live2DDocumentDto
} from '@agent2live/contracts'
import {
  toolSpecOfHandle,
  validateAgentDefinition,
  type ContextSection,
  type NonPipelineAgentDefinition,
  type ToolHandle,
  type ToolScope,
  type ToolSpecification
} from '@agent2live/agent-runtime'
import { type SandboxBackend } from '../../../src/application/sandbox/backend'
import { openDatabase } from '../../../src/platform/db/client'
import { migrate } from '../../../src/platform/db/migrate'
import {
  createLive2DHostDomain,
  type AgentDomainRegistration
} from '../../../src/domains/live2d/agent-domain'
import { ARTWORK_AGENT_SCOPE, artworkAgentDefinitions } from '../../../src/domains/artwork'
import type { Live2DDocumentService } from '../../../src/domains/live2d/documents'
import type { AssetService } from '../../../src/platform/services/assets'
import type {
  ProviderConnectionService,
  ProviderInvocationService,
  ProviderRegistry
} from '../../../src/domains/provider'
import { createAgentRuntime } from '../../../src/application/agent/adapter'
import {
  LIVE2D_BOARD_GENERATE_AGENT_ID,
  LIVE2D_BOARD_PROMPT_AGENT_ID,
  LIVE2D_PREPARATION_DEFINITION_VERSION,
  live2dBoardGenerateDefinition,
  live2dBoardPromptDefinition,
  live2dPreparationAgentDefinitions,
  type Live2DPreparationSnapshot
} from '../../../src/domains/live2d/preparation/agent-definitions'
import {
  LIVE2D_BOARD_GENERATE_TOOL_ID,
  LIVE2D_PREPARATION_AGENT_TOOL_VERSION,
  createPreparationBoardToolHandles,
  live2dBoardGenerateInputSchema,
  type Live2DBoardGenerateInput
} from '../../../src/domains/live2d/preparation/agent-tools'

const migrations = fileURLToPath(new URL('../../../migrations', import.meta.url))

const PROJECT_VERSION_ID = 'l2dpv_registration'
const CONTENT_HASH = 'a'.repeat(64)
const CHANGED_HASH = 'c'.repeat(64)
const SOURCE_ARTWORK_ASSET_ID = 'ast_source_artwork'
const BOARD_ASSET_ID = 'ast_board_main'
const PLAN_HASH = 'b'.repeat(64)
const SENTINEL_DOCUMENT_BODY = 'SENTINEL_DOCUMENT_BODY'

const RESERVED_TOOL_IDS = [
  'sandbox.execute_script',
  'artifact.read',
  'skill.read_reference',
  'agent.ask_user'
] as const

const PREPARATION_TOOLS = ['artifact.read', 'web.search', 'web.fetch']

const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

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
    boardPromptHash: string
    generationSeq: number
  }
  preparation: Live2DDocumentDto
}

function fakeDocuments(): FakeDocuments {
  const preparation = documentDto('l2ddoc_preparation', 'preparation', {
    target: {
      schemaVersion: 'live2d-target-requirements/1',
      bodyRange: 'full_body',
      requireHands: true,
      requireFeet: false,
      expressions: [],
      mouthShapes: 'basic',
      motionRange: 'medium',
      background: 'transparent'
    },
    boardPrompt: '【主视图】\n银发少女正面主视图。',
    boardPromptHash: PLAN_HASH,
    source: { kind: 'art_version', assetId: SOURCE_ARTWORK_ASSET_ID }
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
      boardPromptHash: PLAN_HASH,
      generationSeq: 3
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

function boardGenerationPayload(overrides: Partial<Live2DBoardGeneration> = {}): Live2DBoardGeneration {
  return {
    schemaVersion: LIVE2D_BOARD_GENERATION_SCHEMA,
    assetId: BOARD_ASSET_ID,
    width: 1024,
    height: 1536,
    boardReferenceAssets: [],
    promptHash: PLAN_HASH,
    generationSeq: 3,
    providerVersion: 'mock-image/1',
    ...overrides
  }
}

function fakeBoardHandles(
  documents: Live2DDocumentService,
  generate: (
    input: Live2DBoardGenerateInput,
    context: { runId: string; signal: AbortSignal }
  ) => unknown = () => boardGenerationPayload()
): readonly ToolHandle[] {
  return createPreparationBoardToolHandles({
    documents,
    generate: generate as Parameters<typeof createPreparationBoardToolHandles>[0]['generate']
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
  extras: Partial<Live2DPreparationSnapshot> = {}
): Live2DPreparationSnapshot {
  return {
    schemaVersion: 'live2d-document-snapshot/1',
    projectVersionId: PROJECT_VERSION_ID,
    documentId: 'l2ddoc_preparation',
    documentKind: 'preparation',
    subjectAssetId: null,
    ...extras,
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

function expectTools(definition: { allowedTools: readonly string[] }, tools: readonly string[]) {
  expect(definition.allowedTools).toEqual([...tools])
}

describe('live2d preparation definitions', () => {
  it('validates the board definitions with unique identities', () => {
    const ids = live2dPreparationAgentDefinitions.map((definition) => definition.id)
    expect(ids).toEqual([LIVE2D_BOARD_PROMPT_AGENT_ID, LIVE2D_BOARD_GENERATE_AGENT_ID])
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
    expect(live2dBoardPromptDefinition.limits).toMatchObject({
      contextBudgetTokens: 64_000,
      maxOutputTokens: 8_192
    })

    expect(live2dBoardGenerateDefinition.kind).toBe('workflow')
    expectTools(live2dBoardGenerateDefinition, [LIVE2D_BOARD_GENERATE_TOOL_ID, ...PREPARATION_TOOLS])
    expect(live2dBoardGenerateDefinition.proposalSchema).toBe(LIVE2D_BOARD_GENERATION_SCHEMA)
    expect(live2dBoardGenerateDefinition.projection).not.toBeNull()
    expect(live2dBoardGenerateDefinition.limits).toEqual({})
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
      step.inputFromSnapshot({
        projectVersionId: PROJECT_VERSION_ID,
        boardPromptHash: PLAN_HASH,
        generationSeq: 8,
        imageProviderConnectionId: 'pc_image',
        imageModelId: 'mock-image',
        imageSize: '512x896',
        retryMainAssetId: BOARD_ASSET_ID,
        retryMainHash: CHANGED_HASH,
        retryActions: [{ actionKey: 'eyes.closed', label: '闭眼' }]
      })
    ).toEqual({
      projectVersionId: PROJECT_VERSION_ID,
      boardPromptHash: PLAN_HASH,
      generationSeq: 8,
      providerConnectionId: 'pc_image',
      modelId: 'mock-image',
      imageSize: '512x896',
      retryMainAssetId: BOARD_ASSET_ID,
      retryMainHash: CHANGED_HASH,
      retryActions: [{ actionKey: 'eyes.closed', label: '闭眼' }]
    })
  })

  it('accepts the structured outputs each board definition returns', () => {
    expect(
      live2dBoardPromptDefinition.outputSchema.safeParse({
        schemaVersion: LIVE2D_BOARD_PROMPT_SCHEMA,
        prompt: '单角色正面主视图'
      }).success
    ).toBe(true)
    expect(
      live2dBoardPromptDefinition.outputSchema.safeParse({ schemaVersion: LIVE2D_BOARD_PROMPT_SCHEMA })
        .success
    ).toBe(false)
    expect(live2dBoardGenerateDefinition.outputSchema.safeParse(boardGenerationPayload()).success).toBe(true)
  })
})

describe('live2d preparation projections', () => {
  it('projects target, source prompt, current board prompt and feedback for the prompt agent', () => {
    const sections = projectSections(
      live2dBoardPromptDefinition,
      snapshotFor(
        {
          target: {
            schemaVersion: 'live2d-target-requirements/1',
            bodyRange: 'full_body',
            requireHands: true,
            requireFeet: false,
            expressions: ['微笑'],
            mouthShapes: 'basic',
            motionRange: 'medium',
            background: 'transparent'
          },
          boardPrompt: '当前角色板提示词',
          boardArtAssetId: BOARD_ASSET_ID,
          body: SENTINEL_DOCUMENT_BODY
        },
        {
          subjectAssetId: SOURCE_ARTWORK_ASSET_ID,
          sourcePromptText: '来源提示词',
          feedback: '让双手露出来'
        }
      )
    )

    expect(sections.map((section) => section.id)).toEqual([
      'target',
      'preparation',
      'source-prompt',
      'current-board-prompt',
      'feedback',
      'revision',
      'source-subject',
      'board-subject'
    ])
    expect(sections.find((section) => section.id === 'target')?.text).toContain('bodyRange=full_body')
    expect(sections.find((section) => section.id === 'source-prompt')?.text).toContain('来源提示词')
    expect(sections.find((section) => section.id === 'current-board-prompt')?.text).toBe('当前角色板提示词')
    expect(sections.find((section) => section.id === 'revision')?.text).toContain('mode=revise')
    expect(sections.filter((section) => section.kind === 'sampled')).toHaveLength(2)
    expect(JSON.stringify(sections)).not.toContain(SENTINEL_DOCUMENT_BODY)
  })

  it('carries the frozen prompt hash and board source into the generation projection', () => {
    const sections = projectSections(
      live2dBoardGenerateDefinition,
      snapshotFor(
        {
          source: { kind: 'art_version', assetId: 'ast_source_board' },
          body: SENTINEL_DOCUMENT_BODY
        },
        { boardPromptHash: PLAN_HASH }
      )
    )

    expect(sections.map((section) => section.id)).toEqual(['preparation', 'board-prompt-hash', 'subject'])
    expect(sections.find((section) => section.id === 'board-prompt-hash')?.text).toContain(PLAN_HASH)
    const sampled = sections.filter((section) => section.kind === 'sampled')
    expect(sampled).toHaveLength(1)
    expect(sampled[0]?.media).toEqual([{ assetId: 'ast_source_board', mimeType: 'image/png' }])
    expect(JSON.stringify(sections)).not.toContain(SENTINEL_DOCUMENT_BODY)
  })

  it('fails clearly for malformed snapshots', () => {
    expect(() => projectSections(live2dBoardPromptDefinition, {})).toThrow(/documents\.preparation/)
    expect(() => projectSections(live2dBoardGenerateDefinition, null)).toThrow(/documents\.preparation/)
  })
})

describe('live2d preparation runtime registration', () => {
  it('composes board definitions and tools next to prompt.reverse', async () => {
    const fake = fakeDocuments()
    const generate = vi.fn((_input: Live2DBoardGenerateInput) => boardGenerationPayload())
    const handles = fakeBoardHandles(fake.documents, generate)
    const bundle = runtimeWithDomains([domainWith(fake, handles), artworkDomainStub()])

    expect(bundle.sideEffectOf(LIVE2D_BOARD_GENERATE_TOOL_ID)).toBe('external')

    const generationRun = await bundle.harness.createRun({
      definitionId: LIVE2D_BOARD_GENERATE_AGENT_ID,
      definitionVersion: LIVE2D_PREPARATION_DEFINITION_VERSION,
      scope: { kind: 'live2dDocument', id: fake.preparation.id },
      context: fake.context,
      provider: null,
      idempotencyKey: 'board-generation-registration'
    })
    expect(generationRun).toMatchObject({
      definitionId: LIVE2D_BOARD_GENERATE_AGENT_ID,
      provider: null,
      baseHashes: { live2dDocument: CONTENT_HASH }
    })
    const settled = await bundle.harness.awaitTerminal(generationRun.id)
    expect(settled.status).toBe('completed')
    expect(settled.output).toMatchObject({
      kind: 'proposal',
      proposalSchema: LIVE2D_BOARD_GENERATION_SCHEMA,
      payload: { schemaVersion: LIVE2D_BOARD_GENERATION_SCHEMA, generationSeq: 3 }
    })
    expect(generate).toHaveBeenCalledTimes(1)
    expect(generate.mock.calls[0]?.[0]).toEqual({
      projectVersionId: PROJECT_VERSION_ID,
      boardPromptHash: PLAN_HASH,
      generationSeq: 3
    })

    const promptRun = await bundle.harness.createRun({
      definitionId: LIVE2D_BOARD_PROMPT_AGENT_ID,
      definitionVersion: LIVE2D_PREPARATION_DEFINITION_VERSION,
      scope: { kind: 'live2dDocument', id: fake.preparation.id },
      context: fake.context,
      provider: { connectionId: 'conn_test', modelId: 'model_test' },
      idempotencyKey: 'board-prompt-registration'
    })
    expect(promptRun.definitionId).toBe(LIVE2D_BOARD_PROMPT_AGENT_ID)
    expect(promptRun.provider).toEqual({ connectionId: 'conn_test', modelId: 'model_test' })
    await bundle.harness.interrupt(promptRun.id)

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
    const generate = vi.fn((_input: Live2DBoardGenerateInput) => boardGenerationPayload())
    const bundle = runtimeWithDomains([domainWith(fake, fakeBoardHandles(fake.documents, generate))])

    const run = await bundle.harness.createRun({
      definitionId: LIVE2D_BOARD_GENERATE_AGENT_ID,
      definitionVersion: LIVE2D_PREPARATION_DEFINITION_VERSION,
      scope: { kind: 'live2dDocument', id: fake.preparation.id },
      context: fake.context,
      provider: null,
      idempotencyKey: 'board-base-mismatch'
    })
    const settled = await bundle.harness.awaitTerminal(run.id)

    expect(settled.status).toBe('failed')
    expect(settled.errorCode).toBe('TOOL_BASE_MISMATCH')
    expect(generate).not.toHaveBeenCalled()
  })

  it('rejects a definition identity registered twice at assembly', () => {
    const fake = fakeDocuments()
    const first = domainWith(fake, fakeBoardHandles(fake.documents))
    const second: AgentDomainRegistration = {
      ...createLive2DHostDomain({ documents: fake.documents, tools: [] }),
      scopeKind: 'live2dDocumentShadow'
    }
    expect(() => runtimeWithDomains([first, second])).toThrow(
      `duplicate agent definition: ${LIVE2D_BOARD_PROMPT_AGENT_ID}@${LIVE2D_PREPARATION_DEFINITION_VERSION}`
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
      generate: async () => boardGenerationPayload({ generationSeq: 4 })
    })[0]!

    expect(toolSpecOfHandle(handle)).toMatchObject({
      id: LIVE2D_BOARD_GENERATE_TOOL_ID,
      version: LIVE2D_PREPARATION_AGENT_TOOL_VERSION,
      sideEffect: 'external',
      approval: 'never',
      timeoutMs: 900_000
    })
    expect(RESERVED_TOOL_IDS).not.toContain(handle.id)
    const scope = scopeOf(handle)
    expect(scope).toMatchObject({ kinds: ['live2dDocument'], requiresBase: true })
    const context = {
      run: { id: newId('agentRun'), scope: { kind: 'live2dDocument', id: preparation.id } }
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
