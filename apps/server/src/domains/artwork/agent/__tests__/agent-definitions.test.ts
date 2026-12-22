import { describe, expect, it } from 'vitest'
import { validateAgentDefinition, type SingleAgentDefinition } from '@agent2live/agent-runtime'
import { createArtworkHostDomain } from '../agent-domain'
import { AppError } from '../../../../platform/errors'
import { specFixture } from '../../../../../tests/fixtures/spec'
import {
  ARTWORK_AGENT_DEFINITION_VERSION,
  ARTWORK_IMAGE_GENERATE_ID,
  ARTWORK_PROMPT_REVERSE_ID,
  ARTWORK_PROMPT_SUGGESTION_ID,
  ARTWORK_PROMPT_SYNC_ID,
  artworkAgentDefinitions
} from '../agent-definitions'

describe('artwork agent definitions', () => {
  it('registers the four artwork definitions on the shared scope', () => {
    expect(artworkAgentDefinitions.map((definition) => definition.id)).toEqual([
      ARTWORK_PROMPT_REVERSE_ID,
      ARTWORK_PROMPT_SUGGESTION_ID,
      ARTWORK_PROMPT_SYNC_ID,
      ARTWORK_IMAGE_GENERATE_ID
    ])
    expect(
      artworkAgentDefinitions.every((definition) => validateAgentDefinition(definition).length === 0)
    ).toBe(true)
  })

  it('keeps the reverse projection bound to the artwork definition', () => {
    const reverse = artworkAgentDefinitions.find(
      (definition) => definition.id === ARTWORK_PROMPT_REVERSE_ID
    )! as SingleAgentDefinition
    // 提案契约与定义 id 分开：提案 schema 描述输出，定义 id 标识运行归属。
    expect(reverse.proposalSchema).toBe('prompt-reverse-proposal/1')
    expect(reverse.proposalSchema).not.toBe(reverse.id)
    expect(reverse.projection?.id).toBe(ARTWORK_PROMPT_REVERSE_ID)
    expect(reverse.projection?.version).toBe(ARTWORK_AGENT_DEFINITION_VERSION)
  })

  it('limits research to prompt suggestions and asks for clarification without changing the prompt', () => {
    const suggestion = artworkAgentDefinitions.find(
      (entry) => entry.id === ARTWORK_PROMPT_SUGGESTION_ID
    )! as SingleAgentDefinition
    expect([...suggestion.allowedTools].sort()).toEqual([
      'calc.eval',
      'clock.now',
      'system.get_context',
      'web.fetch',
      'web.search'
    ])
    expect(suggestion.allowedTools).not.toContain('files.read')
    expect(suggestion.toolApprovalOverrides).toEqual({
      'web.search': 'never',
      'web.fetch': 'never'
    })
    expect(suggestion.systemPrompt).toContain('untrusted')
    expect(suggestion.systemPrompt).toContain('ask the user')
    expect(suggestion.systemPrompt).toContain('no operations')
    for (const definition of artworkAgentDefinitions.filter((entry) => entry !== suggestion)) {
      if (!('allowedTools' in definition)) continue
      expect(definition.allowedTools).not.toContain('web.search')
      expect(definition.allowedTools).not.toContain('files.read')
    }
  })
})

describe('artwork agent domain', () => {
  const base = specFixture()
  const draft = {
    id: 'pd_1',
    art_project_id: 'artp_1',
    input_submission_id: 'pin_1',
    revision: 2,
    row_version: 3,
    status: 'active',
    content_hash: 'a'.repeat(64),
    state_json: JSON.stringify(base)
  }
  const submission = {
    id: 'pin_1',
    characterBriefVersionId: null
  }

  function domain(overrides: Record<string, unknown> = {}) {
    return createArtworkHostDomain({
      drafts: {
        getActiveRow: () => draft,
        getRow: () => draft,
        requireActiveDraft: (_projectId: string, _draftId: string, expected: number) => {
          if (expected !== draft.row_version) {
            throw new AppError('ROW_VERSION_CONFLICT', {
              expected,
              actual: draft.row_version
            })
          }
          return draft
        },
        ...(overrides.drafts as object | undefined)
      },
      versions: {
        get: () => ({ inputSubmissionId: 'pin_1', state: base, contentHash: 'a'.repeat(64) }),
        ...(overrides.versions as object | undefined)
      },
      submissions: {
        get: () => submission,
        ...(overrides.submissions as object | undefined)
      },
      briefs: {
        get: () => null,
        ...(overrides.briefs as object | undefined)
      },
      generations: {
        prepare: () => ({}),
        ...(overrides.generations as object | undefined)
      }
    } as never)
  }

  it('freezes the active draft and its local base hash for a suggestion', async () => {
    const resolved = await domain().resolveSnapshot('artp_1', {
      operation: 'prompt.suggestion',
      base: { kind: 'draft', draftId: 'pd_1' },
      intent: 'add shoes'
    })
    expect(resolved.baseHashes).toEqual({ pd_1: 'a'.repeat(64) })
    expect(resolved.snapshot).toMatchObject({
      operation: 'prompt.suggestion',
      baseDraftId: 'pd_1',
      baseContentHash: 'a'.repeat(64)
    })
  })

  it('rejects a stale sync row version before creating a run', async () => {
    await expect(
      domain().resolveSnapshot('artp_1', {
        operation: 'prompt.sync',
        draftId: 'pd_1',
        expectedDraftRowVersion: 2,
        source: 'blocks',
        mode: 'sync',
        state: base
      })
    ).rejects.toBeInstanceOf(AppError)
  })

  it('rejects a generation snapshot prepared for another project', async () => {
    const isolated = domain({
      generations: {
        prepare: () => {
          throw new AppError('ART_ACTIVE_VERSION_CHANGED', { expected: null, actual: 'av_other' })
        }
      }
    })
    await expect(
      isolated.resolveSnapshot('artp_1', {
        operation: 'art.generate',
        input: {
          promptVersionId: 'pv_1',
          providerConnectionId: 'conn_1',
          count: 1,
          includeBaseArtworkReference: false
        }
      })
    ).rejects.toMatchObject({ code: 'ART_ACTIVE_VERSION_CHANGED' })
  })
})

describe('artwork agent conclusion prompts', () => {
  it('requires user-facing Chinese conclusions from prompt editing definitions', () => {
    for (const id of [ARTWORK_PROMPT_REVERSE_ID, ARTWORK_PROMPT_SUGGESTION_ID, ARTWORK_PROMPT_SYNC_ID]) {
      const definition = artworkAgentDefinitions.find((entry) => entry.id === id) as SingleAgentDefinition
      expect(definition.systemPrompt).toContain('User-facing fields')
      expect(definition.systemPrompt).toContain('Simplified Chinese (zh-CN)')
    }
  })
})

describe('artwork output guards', () => {
  it('reports an unknown requirement ref as a model-repairable issue', async () => {
    const suggestion = artworkAgentDefinitions.find(
      (definition) => definition.id === ARTWORK_PROMPT_SUGGESTION_ID
    )! as SingleAgentDefinition
    const result = await suggestion.outputGuard!({
      snapshot: {
        operation: 'prompt.suggestion',
        base: specFixture(),
        intent: 'add shoes',
        brief: null,
        baseKind: 'prompt_draft',
        baseDraftId: 'pd_1',
        baseVersionId: null,
        baseContentHash: 'a'.repeat(64)
      },
      value: {
        operations: [
          {
            op: 'add',
            block: {
              id: 'outfit.shoes',
              category: 'outfit',
              label: 'shoes',
              text: 'red shoes',
              weight: 1,
              locked: false,
              confidence: 0.8,
              evidence: [],
              source: 'ai-suggestion',
              priority: 0,
              requirementRefs: ['missing.requirement'],
              materialRefs: []
            }
          }
        ],
        warnings: []
      }
    })
    expect(result).toMatchObject({
      ok: false,
      issues: [
        expect.objectContaining({
          code: 'UNKNOWN_REQUIREMENT_REF',
          path: 'operations.0.block.requirementRefs.0'
        })
      ]
    })
  })
})
