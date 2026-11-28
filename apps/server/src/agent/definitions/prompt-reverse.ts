import {
  promptReverseOutputSchema,
  type CharacterBriefVersion,
  type PromptBlock,
  type PromptSpecV2
} from '@agent2live/contracts'
import { AgentRuntimeError, type AgentDefinition, type ContextSection } from '@agent2live/agent-runtime'
import { briefToContextText } from '../../prompt/brief-projection'
import { normalizeText } from '../../prompt/normalize'
import { REVERSE_SYSTEM_PROMPT, reverseMockProtocolMarker } from '../../prompt/reverse'
import type { PromptInputSubmissionDto } from '../../services/prompt-submissions'

export const PROMPT_REVERSE_DEFINITION_ID = 'prompt.reverse'

export const PROMPT_REVERSE_DEFINITION_VERSION = '1.0.0'

/** 反推运行所需的领域输入；投影只读取该快照，运行期不再回读草稿。 */
export interface PromptReverseSnapshot {
  base: PromptSpecV2
  submission: PromptInputSubmissionDto
  brief: CharacterBriefVersion | null
  maxImages: number
  maxPromptChars: number
  mockProtocol?: boolean
}

function blockLine(block: PromptBlock): string {
  return `- ${block.id} [${block.category}] locked=${String(block.locked)} ${normalizeText(block.text)}`
}

function summary(id: string, lines: readonly string[]): ContextSection {
  return { id, kind: 'summary', text: lines.join('\n') }
}

function projectSnapshot(snapshot: PromptReverseSnapshot): ContextSection[] {
  const { base, submission, brief } = snapshot
  const requirements = submission.requirements.map(
    (item) => `- [${item.strength}] ${item.id}: ${normalizeText(item.text)}`
  )
  const draft = [
    `lockAll=${String(base.lockAll)}`,
    'Positive blocks:',
    ...(base.blocks.length > 0 ? base.blocks.map(blockLine) : ['(none)']),
    'Negative blocks:',
    ...(base.negativeBlocks.length > 0 ? base.negativeBlocks.map(blockLine) : ['(none)']),
    `constraints: canvas=${base.constraints.canvas.width}x${base.constraints.canvas.height} aspect=${base.constraints.aspect} background=${base.constraints.background}`
  ]
  const briefLines = brief
    ? [briefToContextText(brief.content), `Pinned character brief version: ${brief.id}`]
    : ['(none)', 'Pinned character brief version: (none)']
  // 采样段受模型图片上限约束：超出的引用只留在草稿里，不再发送给模型。
  const sampledRefs = base.materialRefs.slice(0, snapshot.maxImages)
  const materials = sampledRefs.map(
    (item) =>
      `- assetId=${item.assetId} role=${item.role} locked=${String(item.locked)} note=${normalizeText(item.note)}`
  )
  const omitted = base.materialRefs.length - sampledRefs.length
  if (omitted > 0) materials.push(`- ${omitted} more reference image(s) omitted by the model limit`)
  const sections: ContextSection[] = [
    summary('requirements', requirements.length > 0 ? requirements : ['(none)']),
    summary('draft', draft),
    summary('notes', [`Global notes: ${normalizeText(submission.globalNotes) || '(none)'}`]),
    summary('brief', briefLines),
    {
      id: 'materials',
      kind: 'sampled',
      text: materials.length > 0 ? materials.join('\n') : '(none)',
      // 采样段只固定资产引用；实际 mimeType 由 MediaResolver 在装配时从资产存储读取。
      media: sampledRefs.map((item) => ({ assetId: item.assetId, mimeType: 'image/png' as const }))
    }
  ]
  if (snapshot.mockProtocol === true) {
    sections.push(summary('mock-protocol', [reverseMockProtocolMarker({ base, submission })]))
  }
  const rendered = [
    REVERSE_SYSTEM_PROMPT,
    ...sections.map((section) => `## ${section.id}\n${section.text}`)
  ].join('\n\n')
  if (rendered.length > snapshot.maxPromptChars) {
    throw new AgentRuntimeError('PROMPT_LENGTH_EXCEEDS_LIMIT', {
      length: rendered.length,
      limit: snapshot.maxPromptChars
    })
  }
  return sections
}

/** 首个业务 definition：把反推指令固定进 system，领域数据只经投影进入上下文。 */
export const promptReverseAgentDefinition: AgentDefinition = {
  id: PROMPT_REVERSE_DEFINITION_ID,
  version: PROMPT_REVERSE_DEFINITION_VERSION,
  executionMode: 'model',
  systemPolicy: REVERSE_SYSTEM_PROMPT,
  allowedTools: [],
  outputSchema: promptReverseOutputSchema,
  proposalSchema: 'prompt-reverse-proposal/1',
  ambiguityPolicy: 'fail_with_questions',
  projection: {
    id: PROMPT_REVERSE_DEFINITION_ID,
    version: PROMPT_REVERSE_DEFINITION_VERSION,
    project: ({ snapshot }) => projectSnapshot(snapshot as PromptReverseSnapshot)
  },
  limits: {
    maxSteps: 2,
    maxWallTimeMs: 240_000,
    maxToolCalls: 0,
    contextBudgetTokens: 64_000
  }
}
