import { z } from 'zod'
import {
  createGenerationInputSchema,
  promptSpecSchema,
  type CreateGenerationInput,
  type PromptSpecV2
} from '@agent2live/contracts'
import {
  CHAT_DEFAULT_VISION_MAX_IMAGES,
  PROVIDER_DEFAULT_MAX_PROMPT_CHARS
} from '@agent2live/contracts/capabilities'
import type { AgentDomainRegistration } from '../../../platform/agent/contracts'
import type { ToolHandle } from '@agent2live/agent-runtime'
import {
  ARTWORK_AGENT_SCOPE,
  artworkAgentDefinitions,
  type ArtworkAgentSnapshot,
  type ArtworkImageGenerationSnapshot,
  type ArtworkPromptReverseSnapshot,
  type ArtworkPromptSuggestionSnapshot,
  type ArtworkPromptSyncSnapshot,
  type ArtworkRunContext
} from './agent-definitions'
import { AppError } from '../../../platform/errors'
import type { GenerationService } from '../services/generations'
import type { CharacterBriefService } from '../../character'
import type { PromptDraftService, PromptSubmissionRepository, PromptVersionService } from '../../prompt'

const artworkRunContextSchema = z.discriminatedUnion('operation', [
  z
    .object({
      operation: z.literal('prompt.reverse'),
      inputSubmissionId: z.string().min(1).max(64).optional(),
      mockProtocol: z.boolean().optional()
    })
    .strict(),
  z
    .object({
      operation: z.literal('prompt.suggestion'),
      base: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('version'), versionId: z.string().min(1).max(64) }).strict(),
        z.object({ kind: z.literal('draft'), draftId: z.string().min(1).max(64) }).strict()
      ]),
      intent: z.string().trim().min(1).max(2000),
      mockProtocol: z.boolean().optional()
    })
    .strict(),
  z
    .object({
      operation: z.literal('prompt.sync'),
      draftId: z.string().min(1).max(64),
      expectedDraftRowVersion: z.number().int().positive(),
      source: z.enum(['full', 'blocks']),
      mode: z.enum(['sync', 'optimize']),
      state: promptSpecSchema,
      mockProtocol: z.boolean().optional()
    })
    .strict(),
  z
    .object({
      operation: z.literal('art.generate'),
      input: createGenerationInputSchema
    })
    .strict()
])

export interface ArtworkHostDomainDeps {
  drafts: Pick<PromptDraftService, 'getActiveRow' | 'getRow' | 'requireActiveDraft'>
  versions: Pick<PromptVersionService, 'get'>
  submissions: Pick<PromptSubmissionRepository, 'get'>
  briefs: Pick<CharacterBriefService, 'get'>
  generations: Pick<GenerationService, 'prepare'>
  tools?: readonly ToolHandle[]
}

function invalidContext(reason: string): AppError {
  return new AppError('REQUEST_INVALID', { reason: reason.slice(0, 200) })
}

function parseContext(context: Record<string, unknown>): ArtworkRunContext {
  const parsed = artworkRunContextSchema.safeParse(context)
  if (!parsed.success) {
    throw invalidContext(
      parsed.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join('.') || '$'}: ${issue.message}`)
        .join('; ')
    )
  }
  return parsed.data
}

function stateOf(raw: string): PromptSpecV2 {
  try {
    return promptSpecSchema.parse(JSON.parse(raw))
  } catch {
    throw new AppError('SYS_INTERNAL', { reason: 'prompt draft state is invalid' })
  }
}

function inputProjection(snapshot: ArtworkAgentSnapshot): { operation: string } {
  return { operation: snapshot.operation }
}

export function createArtworkHostDomain(input: ArtworkHostDomainDeps): AgentDomainRegistration {
  function briefForSubmission(submissionId: string, projectId: string) {
    const submission = input.submissions.get(projectId, submissionId)
    return {
      submission,
      brief: submission.characterBriefVersionId ? input.briefs.get(submission.characterBriefVersionId) : null
    }
  }

  return {
    scopeKind: ARTWORK_AGENT_SCOPE,
    // 定义与它依赖的快照解析由同一个域注册：作用域、定义与工具不再分两处维护。
    definitions: artworkAgentDefinitions,
    tools: input.tools ?? [],
    async resolveSnapshot(scopeId, rawContext) {
      const context = parseContext(rawContext)
      let snapshot: ArtworkAgentSnapshot
      let baseHashes: Record<string, string> = {}

      if (context.operation === 'prompt.reverse') {
        const draft = input.drafts.getActiveRow(scopeId)
        if (!draft || !draft.input_submission_id) {
          throw invalidContext('prompt reverse requires an active draft with a submission')
        }
        if (context.inputSubmissionId && context.inputSubmissionId !== draft.input_submission_id) {
          throw invalidContext('inputSubmissionId does not match the active draft')
        }
        const { submission, brief } = briefForSubmission(draft.input_submission_id, scopeId)
        const base = stateOf(draft.state_json)
        if (base.lockAll) throw new AppError('PROMPT_BLOCK_LOCKED', { blockId: '*' })
        snapshot = {
          operation: 'prompt.reverse',
          base,
          submission,
          brief,
          maxImages: CHAT_DEFAULT_VISION_MAX_IMAGES,
          maxPromptChars: PROVIDER_DEFAULT_MAX_PROMPT_CHARS,
          mockProtocol: context.mockProtocol ?? false,
          baseDraftId: draft.id,
          baseDraftRevision: draft.revision,
          baseDraftRowVersion: draft.row_version,
          baseContentHash: draft.content_hash
        } satisfies ArtworkPromptReverseSnapshot
        baseHashes = { [draft.id]: draft.content_hash }
      } else if (context.operation === 'prompt.suggestion') {
        if (context.base.kind === 'draft') {
          const draft = input.drafts.getRow(scopeId, context.base.draftId)
          if (draft.status !== 'active') {
            throw new AppError('PROMPT_DRAFT_REQUIRED', { artProjectId: scopeId })
          }
          if (!draft.input_submission_id) {
            throw new AppError('PROMPT_INPUT_REQUIRED', { artProjectId: scopeId })
          }
          const { brief } = briefForSubmission(draft.input_submission_id, scopeId)
          const base = stateOf(draft.state_json)
          if (base.lockAll) throw new AppError('PROMPT_BLOCK_LOCKED', { blockId: '*' })
          snapshot = {
            operation: 'prompt.suggestion',
            base,
            brief,
            intent: context.intent,
            mockProtocol: context.mockProtocol ?? false,
            baseKind: 'prompt_draft',
            baseDraftId: draft.id,
            baseVersionId: null,
            baseRevision: draft.revision,
            baseDraftRowVersion: draft.row_version,
            baseContentHash: draft.content_hash
          } satisfies ArtworkPromptSuggestionSnapshot
          baseHashes = { [draft.id]: draft.content_hash }
        } else {
          const version = input.versions.get(scopeId, context.base.versionId)
          const brief = version.characterBriefVersionId
            ? input.briefs.get(version.characterBriefVersionId)
            : null
          snapshot = {
            operation: 'prompt.suggestion',
            base: version.state,
            brief,
            intent: context.intent,
            mockProtocol: context.mockProtocol ?? false,
            baseKind: 'prompt_version',
            baseDraftId: null,
            baseVersionId: version.id,
            baseRevision: null,
            baseDraftRowVersion: null,
            baseContentHash: version.contentHash
          } satisfies ArtworkPromptSuggestionSnapshot
          baseHashes = { [version.id]: version.contentHash }
        }
      } else if (context.operation === 'prompt.sync') {
        const draft = input.drafts.requireActiveDraft(
          scopeId,
          context.draftId,
          context.expectedDraftRowVersion
        )
        if (!draft.input_submission_id) {
          throw new AppError('PROMPT_INPUT_REQUIRED', { artProjectId: scopeId })
        }
        const { brief } = briefForSubmission(draft.input_submission_id, scopeId)
        snapshot = {
          operation: 'prompt.sync',
          state: structuredClone(context.state),
          brief,
          source: context.source,
          mode: context.mode,
          mockProtocol: context.mockProtocol ?? false,
          draftId: draft.id,
          baseRevision: draft.revision,
          baseDraftRowVersion: draft.row_version,
          baseContentHash: draft.content_hash
        } satisfies ArtworkPromptSyncSnapshot
        baseHashes = { [draft.id]: draft.content_hash }
      } else {
        const inputData: CreateGenerationInput = structuredClone(context.input)
        snapshot = {
          operation: 'art.generate',
          input: inputData,
          generation: input.generations.prepare(scopeId, inputData),
          promptVersionHash: input.versions.get(scopeId, inputData.promptVersionId).contentHash
        } satisfies ArtworkImageGenerationSnapshot
        baseHashes = {
          [inputData.promptVersionId]: input.versions.get(scopeId, inputData.promptVersionId).contentHash
        }
      }

      return {
        snapshot: structuredClone({ ...snapshot, ...inputProjection(snapshot) }),
        baseHashes
      }
    },
    async verifyBase(scopeId, recorded) {
      const changed = new Set<string>()
      for (const [id, hash] of Object.entries(recorded)) {
        try {
          const current = id.startsWith('pd_')
            ? input.drafts.getRow(scopeId, id).content_hash
            : id.startsWith('pv_')
              ? input.versions.get(scopeId, id).contentHash
              : null
          if (current !== hash) changed.add(id)
        } catch {
          changed.add(id)
        }
      }
      return [...changed]
    }
  }
}
