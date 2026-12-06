import {
  artworkGenerationResultSchema,
  promptReverseOutputSchema,
  promptSuggestionOutputSchema,
  promptSyncOutputSchema,
  type CharacterBriefVersion,
  type CreateGenerationInput,
  type PromptSpecV2,
  type PromptSuggestionOutput,
  type PromptSyncOutput
} from '@agent2live/contracts'
import type { AgentDefinition, AgentOutputGuardResult, ContextSection } from '@agent2live/agent-runtime'
import type { PreparedGeneration } from '../generation/request'
import { REVERSE_SYSTEM_PROMPT, buildReverseState } from '../prompt/reverse'
import { buildSuggestionPrompt, validateSuggestionOutput } from '../prompt/suggestion'
import { applyPromptSyncOutput, buildPromptSyncMessages } from '../prompt/sync'
import { createPromptReverseProjection, type PromptReverseSnapshot } from './prompt-reverse-projection'

export const ARTWORK_AGENT_SCOPE = 'artProject'
export const ARTWORK_PROMPT_REVERSE_ID = 'artwork.prompt.reverse'
export const ARTWORK_PROMPT_SUGGESTION_ID = 'artwork.prompt.suggestion'
export const ARTWORK_PROMPT_SYNC_ID = 'artwork.prompt.sync'
export const ARTWORK_IMAGE_GENERATE_ID = 'artwork.image.generate'
export const ARTWORK_AGENT_DEFINITION_VERSION = '1.0.0'

export type ArtworkRunContext =
  | {
      operation: 'prompt.reverse'
      inputSubmissionId?: string | undefined
      mockProtocol?: boolean | undefined
    }
  | {
      operation: 'prompt.suggestion'
      base: { kind: 'version'; versionId: string } | { kind: 'draft'; draftId: string }
      intent: string
      mockProtocol?: boolean | undefined
    }
  | {
      operation: 'prompt.sync'
      draftId: string
      expectedDraftRowVersion: number
      source: 'full' | 'blocks'
      mode: 'sync' | 'optimize'
      state: PromptSpecV2
      mockProtocol?: boolean | undefined
    }
  | { operation: 'art.generate'; input: CreateGenerationInput }

export interface ArtworkPromptSuggestionSnapshot {
  operation: 'prompt.suggestion'
  base: PromptSpecV2
  brief: CharacterBriefVersion | null
  intent: string
  mockProtocol: boolean
  baseKind: 'prompt_draft' | 'prompt_version'
  baseDraftId: string | null
  baseVersionId: string | null
  baseRevision: number | null
  baseDraftRowVersion: number | null
  baseContentHash: string
}

export interface ArtworkPromptReverseSnapshot extends PromptReverseSnapshot {
  operation: 'prompt.reverse'
  baseDraftId: string
  baseDraftRevision: number
  baseDraftRowVersion: number
  baseContentHash: string
}

export interface ArtworkPromptSyncSnapshot {
  operation: 'prompt.sync'
  state: PromptSpecV2
  brief: CharacterBriefVersion | null
  source: 'full' | 'blocks'
  mode: 'sync' | 'optimize'
  mockProtocol: boolean
  draftId: string
  baseRevision: number
  baseDraftRowVersion: number
  baseContentHash: string
}

export interface ArtworkImageGenerationSnapshot {
  operation: 'art.generate'
  input: CreateGenerationInput
  generation: PreparedGeneration
  promptVersionHash: string
}

export type ArtworkAgentSnapshot =
  | ArtworkPromptReverseSnapshot
  | ArtworkPromptSuggestionSnapshot
  | ArtworkPromptSyncSnapshot
  | ArtworkImageGenerationSnapshot

function userTextOf(messages: ReturnType<typeof buildSuggestionPrompt>['messages']): string {
  const content = messages[1]?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((part): part is Extract<(typeof content)[number], { type: 'text' }> => part.type === 'text')
    .map((part) => part.text)
    .join('\n')
}

function summary(id: string, text: string): ContextSection {
  return { id, kind: 'summary', text }
}

function failed(code: string, path: string, message: string): AgentOutputGuardResult {
  return { ok: false, issues: [{ code, path, message }] }
}

async function reverseGuard({
  snapshot,
  value
}: {
  snapshot: unknown
  value: unknown
}): Promise<AgentOutputGuardResult> {
  const input = snapshot as PromptReverseSnapshot
  try {
    buildReverseState(
      input.base,
      input.submission,
      value as Parameters<typeof buildReverseState>[2],
      input.brief
    )
    return { ok: true, issues: [] }
  } catch {
    return failed(
      'PROMPT_REVERSE_NOT_APPLICABLE',
      '$',
      'The proposal conflicts with the current prompt, submission, or character brief.'
    )
  }
}

async function suggestionGuard({
  snapshot,
  value
}: {
  snapshot: unknown
  value: unknown
}): Promise<AgentOutputGuardResult> {
  const input = snapshot as ArtworkPromptSuggestionSnapshot
  const output = value as PromptSuggestionOutput
  const requirements = new Set(input.base.sourceRequirements.map((item) => item.id))
  const materials = new Set(input.base.materialRefs.map((item) => item.assetId))
  for (const [index, operation] of output.operations.entries()) {
    if (operation.op !== 'add') continue
    for (const [refIndex, ref] of operation.block.requirementRefs.entries()) {
      if (!requirements.has(ref)) {
        return failed(
          'UNKNOWN_REQUIREMENT_REF',
          `operations.${index}.block.requirementRefs.${refIndex}`,
          'Only use ids present in sourceRequirements; use [] when no requirement is cited.'
        )
      }
    }
    for (const [refIndex, assetId] of operation.block.materialRefs.entries()) {
      if (!materials.has(assetId)) {
        return failed(
          'UNKNOWN_MATERIAL_REF',
          `operations.${index}.block.materialRefs.${refIndex}`,
          'Only use asset ids present in materialRefs; use [] when no material is cited.'
        )
      }
    }
  }
  try {
    validateSuggestionOutput(input.base, output)
    return { ok: true, issues: [] }
  } catch {
    return failed(
      'SUGGESTION_NOT_APPLICABLE',
      '$',
      'The operations must apply exactly to the current prompt without touching locked blocks.'
    )
  }
}

async function syncGuard({
  snapshot,
  value
}: {
  snapshot: unknown
  value: unknown
}): Promise<AgentOutputGuardResult> {
  const input = snapshot as ArtworkPromptSyncSnapshot
  try {
    applyPromptSyncOutput(
      {
        providerConnectionId: 'agent-runtime',
        source: input.source,
        mode: input.mode,
        state: input.state
      },
      value as PromptSyncOutput
    )
    return { ok: true, issues: [] }
  } catch {
    return failed(
      'PROMPT_SYNC_NOT_APPLICABLE',
      '$',
      'The synchronized output must preserve the current prompt and use exact before values.'
    )
  }
}

const reverseDefinition: AgentDefinition = {
  id: ARTWORK_PROMPT_REVERSE_ID,
  version: ARTWORK_AGENT_DEFINITION_VERSION,
  kind: 'single',
  systemPolicy: REVERSE_SYSTEM_PROMPT,
  allowedTools: [],
  outputSchema: promptReverseOutputSchema,
  outputRepairAttempts: 1,
  outputGuard: reverseGuard,
  proposalSchema: 'prompt-reverse-proposal/1',
  ambiguityPolicy: 'fail_with_questions',
  projection: createPromptReverseProjection(ARTWORK_PROMPT_REVERSE_ID, ARTWORK_AGENT_DEFINITION_VERSION),
  limits: {
    maxSteps: 3,
    maxWallTimeMs: 240_000,
    maxToolCalls: 0,
    contextBudgetTokens: 64_000
  }
}

const suggestionDefinition: AgentDefinition = {
  id: ARTWORK_PROMPT_SUGGESTION_ID,
  version: ARTWORK_AGENT_DEFINITION_VERSION,
  kind: 'single',
  systemPolicy: 'Edit structured prompt data and return strict JSON through the supplied output contract.',
  allowedTools: [],
  outputSchema: promptSuggestionOutputSchema,
  outputRepairAttempts: 1,
  outputGuard: suggestionGuard,
  proposalSchema: 'prompt-suggestion-proposal/1',
  ambiguityPolicy: 'fail_with_questions',
  projection: {
    id: ARTWORK_PROMPT_SUGGESTION_ID,
    version: ARTWORK_AGENT_DEFINITION_VERSION,
    project: ({ snapshot }) => {
      const input = snapshot as ArtworkPromptSuggestionSnapshot
      return [
        summary(
          'suggestion',
          userTextOf(
            buildSuggestionPrompt(input.base, input.brief, input.intent, input.mockProtocol, 20_000).messages
          )
        )
      ]
    }
  },
  limits: {
    maxSteps: 3,
    maxWallTimeMs: 120_000,
    maxToolCalls: 0,
    contextBudgetTokens: 48_000
  }
}

const syncDefinition: AgentDefinition = {
  id: ARTWORK_PROMPT_SYNC_ID,
  version: ARTWORK_AGENT_DEFINITION_VERSION,
  kind: 'single',
  systemPolicy:
    'Synchronize structured prompt representations and return strict JSON through the supplied output contract.',
  allowedTools: [],
  outputSchema: promptSyncOutputSchema,
  outputRepairAttempts: 1,
  outputGuard: syncGuard,
  proposalSchema: 'prompt-sync-proposal/1',
  ambiguityPolicy: 'fail_with_questions',
  projection: {
    id: ARTWORK_PROMPT_SYNC_ID,
    version: ARTWORK_AGENT_DEFINITION_VERSION,
    project: ({ snapshot }) => {
      const input = snapshot as ArtworkPromptSyncSnapshot
      return [
        summary(
          'prompt-sync',
          userTextOf(
            buildPromptSyncMessages(
              {
                providerConnectionId: 'agent-runtime',
                source: input.source,
                mode: input.mode,
                state: input.state
              },
              input.brief
            ).messages
          )
        )
      ]
    }
  },
  limits: {
    maxSteps: 3,
    maxWallTimeMs: 150_000,
    maxToolCalls: 0,
    contextBudgetTokens: 48_000
  }
}

const imageGenerationDefinition: AgentDefinition = {
  id: ARTWORK_IMAGE_GENERATE_ID,
  version: ARTWORK_AGENT_DEFINITION_VERSION,
  kind: 'workflow',
  systemPolicy: 'Run the deterministic image generation tool with the frozen artwork request.',
  allowedTools: [ARTWORK_IMAGE_GENERATE_ID],
  outputSchema: artworkGenerationResultSchema,
  proposalSchema: 'artwork-generation-result/1',
  ambiguityPolicy: 'fail_with_questions',
  projection: null,
  limits: {
    maxSteps: 1,
    maxWallTimeMs: 150_000,
    maxToolCalls: 1
  },
  toolWorkflow: [
    {
      toolId: ARTWORK_IMAGE_GENERATE_ID,
      inputFromSnapshot: (snapshot) => ({
        generation: (snapshot as ArtworkImageGenerationSnapshot).generation
      })
    }
  ]
}

export const artworkAgentDefinitions: readonly AgentDefinition[] = [
  reverseDefinition,
  suggestionDefinition,
  syncDefinition,
  imageGenerationDefinition
]
