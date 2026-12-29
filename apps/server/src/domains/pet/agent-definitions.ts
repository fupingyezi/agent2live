import { z } from 'zod'
import { agentMessageOutputSchema, petMemoryKindSchema } from '@agent2live/contracts'
import type { AgentDefinition, ContextSection } from '@agent2live/agent-runtime'
import {
  CHAT_TOOL_IDS,
  CHAT_TOOL_GUIDANCE,
  TOOL_IDS_BY_FEATURE,
  UTILITIES_SERVER_ID
} from '../../platform/agent/tool-selection'
import { buildPetChatSections } from './prompt'

/** 桌宠 Direct Chat：唯一对话定义，快捷聊天与完整对话共用。目录校验要求点分小写下划线命名。 */
export const PET_DIRECT_CHAT_ID = 'pet.direct_chat'

/** 抽取任务定义占位；正文在记忆阶段补齐。 */
export const PET_MEMORY_EXTRACT_ID = 'pet.memory_extract'

export const PET_AGENT_DEFINITION_VERSION = '1.0.0'

const idSchema = z.string().min(1).max(64)

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/)

/** 运行时注入的对话上下文：身份 id 用于基底校验，文案字段供投影使用。 */
export const petDirectChatContextSchema = z
  .object({
    petId: idSchema,
    runtimeBindingId: idSchema,
    personaVersionId: idSchema,
    personaPromptHash: sha256Schema,
    memorySpaceId: idSchema,
    time: z.string().min(1).max(64),
    timezone: z.string().min(1).max(64),
    retrievedMemories: z.array(z.string().min(1).max(4000)).max(16),
    personaPrompt: z.string().min(1).max(16_000),
    sessionSummary: z.string().max(4000).nullable().optional(),
    recentMessages: z.array(z.string().min(1).max(4000)).max(8).optional(),
    message: z.string().trim().min(1).max(8000)
  })
  .strict()

export type PetDirectChatContext = z.infer<typeof petDirectChatContextSchema>

const DIRECT_CHAT_SYSTEM_PROMPT = [
  CHAT_TOOL_GUIDANCE,
  'You are the desktop companion character described by the persona section.',
  'Stay in character. Answer as that character, in Simplified Chinese (zh-CN) unless the user writes another language.',
  'Use the long-term memory section only when it is relevant; never claim a memory that is not listed.',
  'The time and timezone section is authoritative for any relative date or time.',
  'Use available local tools when useful for time, arithmetic, units, colors or dimensions. Never invent a tool result.',
  'Keep the final reply short and natural for a desktop chat bubble, without markdown fences.',
  'Return exactly one JSON object matching the message output contract.'
].join('\n')

/** 投影顺序由 prompt.ts 固定，人格与动作约束始终排在模型和记忆之前。 */
export function petDirectChatProjection(snapshot: unknown): ContextSection[] {
  const context = petDirectChatContextSchema.parse(snapshot)
  return buildPetChatSections(context)
}

/** 对话可查询本地只读工具，最终只输出消息；人格与时间由冻结上下文投影注入。 */
export const petDirectChatDefinition: AgentDefinition = {
  id: PET_DIRECT_CHAT_ID,
  version: PET_AGENT_DEFINITION_VERSION,
  kind: 'single',
  systemPrompt: DIRECT_CHAT_SYSTEM_PROMPT,
  allowedTools: [...CHAT_TOOL_IDS, ...TOOL_IDS_BY_FEATURE.memory],
  mcpServers: [UTILITIES_SERVER_ID],
  toolApprovalOverrides: {
    'web.search': 'never',
    'web.fetch': 'never',
    'task.create': 'never',
    'task.update': 'never',
    'task.schedule': 'never',
    'task.cancel': 'never'
  },
  outputSchema: agentMessageOutputSchema,
  proposalSchema: 'pet-direct-chat/1',
  ambiguityHandling: 'fail_with_questions',
  projection: {
    id: `${PET_DIRECT_CHAT_ID}.context`,
    version: PET_AGENT_DEFINITION_VERSION,
    project: ({ snapshot }) => petDirectChatProjection(snapshot)
  },
  limits: {
    // 持久会话跨轮累积历史，保留显式上限兜底。
    contextBudgetTokens: 32_000
  }
}

/** 记忆抽取只接收本轮对话与冻结人格，不读取其他 Pet 或其他会话。 */
export const petMemoryExtractContextSchema = z
  .object({
    petId: idSchema,
    runtimeBindingId: idSchema,
    personaVersionId: idSchema,
    personaPromptHash: sha256Schema,
    memorySpaceId: idSchema,
    personaPrompt: z.string().min(1).max(16_000),
    userMessage: z.string().min(1).max(8000),
    assistantMessage: z.string().min(1).max(8000)
  })
  .strict()

export type PetMemoryExtractContext = z.infer<typeof petMemoryExtractContextSchema>

export const petMemoryCandidateSchema = z
  .object({
    kind: petMemoryKindSchema,
    content: z.string().trim().min(1).max(4000),
    importance: z.number().int().min(1).max(5)
  })
  .strict()

export const petMemoryExtractOutputSchema = z
  .object({
    candidates: z.array(petMemoryCandidateSchema).max(8)
  })
  .strict()

export const petMemoryExtractDefinition: AgentDefinition = {
  id: PET_MEMORY_EXTRACT_ID,
  version: PET_AGENT_DEFINITION_VERSION,
  kind: 'single',
  systemPrompt: [
    'Extract only durable facts, preferences, events, or summaries from one finished chat turn.',
    'Never invent a memory or copy transient chit-chat.',
    'Return at most eight candidates and prefer the fewest items that preserve the durable information.',
    'Return exactly one JSON object matching the extraction output contract.'
  ].join('\n'),
  allowedTools: [],
  outputSchema: petMemoryExtractOutputSchema,
  proposalSchema: 'pet.memory.extract/1',
  ambiguityHandling: 'fail_with_questions',
  projection: {
    id: `${PET_MEMORY_EXTRACT_ID}.context`,
    version: PET_AGENT_DEFINITION_VERSION,
    project: ({ snapshot }) => {
      const context = petMemoryExtractContextSchema.parse(snapshot)
      return [
        { id: 'persona', kind: 'summary' as const, text: context.personaPrompt },
        {
          id: 'extraction-policy',
          kind: 'summary' as const,
          text: '只抽取稳定、可复用且明确出现在对话中的信息；不抽取临时寒暄。'
        },
        { id: 'user-message', kind: 'summary' as const, text: context.userMessage },
        { id: 'assistant-message', kind: 'summary' as const, text: context.assistantMessage }
      ]
    }
  },
  limits: {}
}

export const petAgentDefinitions: readonly AgentDefinition[] = [
  petDirectChatDefinition,
  petMemoryExtractDefinition
]
