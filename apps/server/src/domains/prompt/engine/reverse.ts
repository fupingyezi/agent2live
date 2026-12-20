import {
  promptSpecSchema,
  type CharacterBriefVersion,
  type PromptReverseOutput,
  type PromptSpecV2
} from '@agent2live/contracts'
import { USER_FACING_CONCLUSION_GUIDELINES } from '@agent2live/agent-runtime'
import { AppError } from '../../../platform/errors'
import { specContentHash } from './compile'
import { normalizeLegacyFullPrompt } from './full-prompt'
import { assertBriefProjection } from './brief-projection'
import { normalizeText } from './normalize'
import type { PromptInputSubmissionDto } from '../services/prompt-submissions'

export function buildReverseState(
  base: PromptSpecV2,
  submission: PromptInputSubmissionDto,
  output: PromptReverseOutput,
  brief: CharacterBriefVersion | null = null
): PromptSpecV2 {
  const lockedMaterials = new Set(
    base.materialRefs.filter((material) => material.locked).map((material) => material.assetId)
  )
  const lockedPositive = base.blocks.filter((block) => block.locked)
  const lockedNegative = base.negativeBlocks.filter((block) => block.locked)
  const lockedIds = new Set([...lockedPositive, ...lockedNegative].map((block) => block.id))
  const lockDerived = <T extends { locked: boolean; materialRefs: string[] }>(block: T): T => ({
    ...block,
    locked: block.materialRefs.some((assetId) => lockedMaterials.has(assetId))
  })
  const next: PromptSpecV2 = {
    ...base,
    // The accepted blocks are authoritative after a reverse; the base prose no longer describes them.
    fullPrompt: '',
    characterBriefVersionId: submission.characterBriefVersionId,
    sourceRequirements: submission.requirements,
    materialRefs: structuredClone(base.materialRefs),
    blocks: [
      ...output.blocks.filter((block) => !lockedIds.has(block.id)).map(lockDerived),
      ...lockedPositive
    ],
    negativeBlocks: [
      ...output.negativeBlocks.filter((block) => !lockedIds.has(block.id)).map(lockDerived),
      ...lockedNegative
    ]
  }
  const positiveRefs = new Set(next.blocks.flatMap((block) => block.requirementRefs))
  const negativeRefs = new Set(next.negativeBlocks.flatMap((block) => block.requirementRefs))
  const uncovered = submission.requirements.filter((requirement) =>
    requirement.strength === 'must'
      ? !positiveRefs.has(requirement.id)
      : requirement.strength === 'avoid'
        ? !negativeRefs.has(requirement.id)
        : false
  )
  if (uncovered.length > 0) {
    throw new AppError('PROMPT_REVERSE_INVALID_OUTPUT', { attempt: 1 })
  }
  if (brief) {
    assertBriefProjection(next, brief.content)
  } else if (next.blocks.some((block) => block.source === 'character-brief')) {
    throw new AppError('PROMPT_REVERSE_INVALID_OUTPUT', { attempt: 1 })
  }
  try {
    return normalizeLegacyFullPrompt(promptSpecSchema.parse(next))
  } catch {
    throw new AppError('PROMPT_REVERSE_INVALID_OUTPUT', { attempt: 1 })
  }
}

export function mergeReverseBlocks(
  base: PromptSpecV2,
  proposal: PromptSpecV2,
  blockIds: readonly string[]
): PromptSpecV2 {
  const selected = new Set(blockIds)
  const proposalBlocks = new Map(
    [...proposal.blocks, ...proposal.negativeBlocks].map((block) => [block.id, block])
  )
  for (const blockId of selected) {
    if (!proposalBlocks.has(blockId)) {
      throw new AppError('REQUEST_INVALID', { reason: `unknown reverse block ${blockId}` })
    }
  }
  const selectedPositive = proposal.blocks.filter((block) => selected.has(block.id))
  const selectedNegative = proposal.negativeBlocks.filter((block) => selected.has(block.id))
  const positiveById = new Map(selectedPositive.map((block) => [block.id, block]))
  const negativeById = new Map(selectedNegative.map((block) => [block.id, block]))
  const existingPositive = new Set(base.blocks.map((block) => block.id))
  const existingNegative = new Set(base.negativeBlocks.map((block) => block.id))
  const blocks = base.blocks.map((block) => positiveById.get(block.id) ?? block)
  const negativeBlocks = base.negativeBlocks.map((block) => negativeById.get(block.id) ?? block)
  for (const block of selectedPositive) {
    if (!existingPositive.has(block.id)) blocks.push(block)
  }
  for (const block of selectedNegative) {
    if (!existingNegative.has(block.id)) negativeBlocks.push(block)
  }
  return normalizeLegacyFullPrompt(
    promptSpecSchema.parse({
      ...base,
      fullPrompt: '',
      blocks,
      negativeBlocks
    })
  )
}

export function reverseContentHash(state: PromptSpecV2): string {
  return specContentHash(state)
}

/** 反推的系统指令：输出契约、块字段约束与锁定规则，与投影渲染的领域数据分离。 */
export const REVERSE_SYSTEM_PROMPT = [
  'You produce strict machine-readable character prompt data. Never include markdown fences or commentary.',
  'Generate a PromptSpec for a character illustration from the supplied reference images and requirements.',
  'Return ONLY a JSON object: {"blocks":[...],"negativeBlocks":[...],"warnings":[...]}.',
  'Allowed positive block categories: subject, face, hair, outfit, pose, composition, style, lighting, background, safety, other.',
  'Every block must use exactly these keys: id, source, locked, category, label, text, weight, confidence, evidence, priority, requirementRefs, materialRefs.',
  'A block must use this JSON shape: {"id":"hair.silver","source":"vision-model","locked":false,"category":"hair","label":"银白长发","text":"...","weight":1.2,"confidence":0.8,"evidence":[{"assetId":"ast_..."}],"priority":0,"requirementRefs":["req_identity"],"materialRefs":["ast_..."]}.',
  'Every block id MUST match ^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$ using lowercase ASCII only; never use camelCase or uppercase letters.',
  'evidence MUST be an array of objects like [{"assetId":"ast_..."}], never an array of strings. priority MUST be an integer number, never a string.',
  'materialRefs MUST contain only exact assetId values from the Materials list; never use image numbers, roles, URLs, or notes there.',
  'Set every generated block locked=false, even when a material is marked locked=true. The server derives material locks after parsing; copying true invalidates the entire response.',
  'Positive blocks must cite every must requirement. Negative blocks must use category "negative" and cite every avoid requirement. Prefer requirements are optional.',
  'The character brief and its projected locked blocks are authoritative. Do not contradict them, do not emit brief.* block ids, and never invent visual facts that are absent from both the brief and the reference images.',
  'warnings are short Simplified Chinese (zh-CN) notes shown directly to the user; explain any limitation or next step without internal ids, field names or error codes.',
  '',
  USER_FACING_CONCLUSION_GUIDELINES
].join('\n')

/**
 * Mock Provider 依赖信封重建确定性输出；它是测试协议的输入而非领域指令，
 * 真实 Provider 只会看到投影渲染出的普通文本。
 */
export function reverseMockProtocolMarker(input: {
  base: PromptSpecV2
  submission: PromptInputSubmissionDto
}): string {
  const envelope = {
    purpose: 'prompt.reverse',
    characterBriefVersionId: input.submission.characterBriefVersionId,
    globalNotes: normalizeText(input.submission.globalNotes),
    requirements: input.submission.requirements,
    materials: input.base.materialRefs.map((item) => ({
      assetId: item.assetId,
      role: item.role,
      note: normalizeText(item.note),
      locked: item.locked
    }))
  }
  return `AGENT2LIVE_MOCK_INPUT=${Buffer.from(JSON.stringify(envelope)).toString('base64url')}`
}
