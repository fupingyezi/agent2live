import { z } from 'zod'
import { agentSessionSummaryOutputSchema } from '@agent2live/contracts'
import {
  USER_FACING_CONCLUSION_GUIDELINES,
  type ContextSection,
  type SingleAgentDefinition
} from '@agent2live/agent-runtime'
import {
  CHAT_TOOL_IDS,
  CHAT_TOOL_GUIDANCE,
  TOOL_IDS_BY_FEATURE,
  UTILITIES_SERVER_ID
} from '../../platform/agent/tool-selection'

/**
 * 核心定义：不绑定任何领域 scope，进程启动即注册。
 * 与领域无关是唯一判据——需要 resolveSnapshot 解析域数据的定义，归该域的目录。
 */
export const AGENT_DEBUG_CHAT_ID = 'agent.debug.chat'

export const AGENT_DEBUG_CHAT_VERSION = '1.0.0'

const debugContextSchema = z
  .object({
    message: z.string().trim().min(1).max(20_000),
    instructions: z.string().trim().min(1).max(4_000).optional()
  })
  .strict()

const DEBUG_CHAT_SYSTEM_PROMPT = [
  CHAT_TOOL_GUIDANCE,
  'You are the Agent2Live Agent debug conversation assistant.',
  'Use the supplied debug context, session history and available local tool results.',
  'When a missing fact makes the answer ambiguous, use agent.ask_user instead of guessing.',
  'Do not claim that a tool ran, a candidate was applied, or a project changed unless that event is present in the provided history.',
  'Return exactly one JSON object with a non-empty message field and no markdown or surrounding text.',
  USER_FACING_CONCLUSION_GUIDELINES
].join('\n')

export const agentDebugChatDefinition: SingleAgentDefinition = {
  id: AGENT_DEBUG_CHAT_ID,
  version: AGENT_DEBUG_CHAT_VERSION,
  kind: 'single',
  systemPrompt: DEBUG_CHAT_SYSTEM_PROMPT,
  allowedTools: ['agent.ask_user', ...CHAT_TOOL_IDS, ...TOOL_IDS_BY_FEATURE.bash],
  mcpServers: [UTILITIES_SERVER_ID],
  toolApprovalOverrides: {
    'files.list': 'always',
    'files.read': 'always',
    'files.search': 'always'
  },
  outputSchema: z
    .object({
      message: z.string().trim().min(1).max(20_000)
    })
    .strict(),
  proposalSchema: 'agent-debug-chat/1',
  ambiguityHandling: 'ask',
  projection: {
    id: 'agent.debug.chat.context',
    version: '1.0.0',
    project({ snapshot }) {
      const context = debugContextSchema.parse(snapshot)
      return [
        ...(context.instructions === undefined
          ? []
          : [
              {
                id: 'debug-instructions',
                kind: 'summary' as const,
                text: context.instructions
              }
            ]),
        {
          id: 'user-message',
          kind: 'summary',
          text: context.message
        }
      ]
    }
  },
  limits: {
    // 调试会话跨消息复用，保留显式上限兜底。
    contextBudgetTokens: 32_000
  }
}

export const AGENT_SESSION_COMPACT_ID = 'agent.session.compact'

export const AGENT_SESSION_COMPACT_VERSION = '1.0.0'

const SUMMARY_INPUT_SECTION_CHARS = 64_000

const COMPACTION_SYSTEM_PROMPT = [
  'You are the Session memory compaction engine.',
  'Summarize only the provided transcript and deterministic facts.',
  'The deterministic facts are authoritative. Do not invent run IDs, asset IDs, layer IDs, operations, decisions, or errors.',
  'The image manifest is an index only; images are not available in this call and must not be inferred beyond their descriptions.',
  'Preserve user corrections, rejected work, unresolved questions, and the current next step.',
  'Do not call tools.',
  'Return one strict JSON object matching the output contract.'
].join('\n')

function recordOf(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function textSection(id: string, value: unknown): ContextSection {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? null)
  return {
    id,
    kind: 'summary',
    text: text.slice(0, SUMMARY_INPUT_SECTION_CHARS)
  }
}

const compactionProjection = {
  id: `${AGENT_SESSION_COMPACT_ID}.context`,
  version: AGENT_SESSION_COMPACT_VERSION,
  project({ snapshot }: { snapshot: unknown }): ContextSection[] {
    const input = recordOf(snapshot) ?? {}
    return [
      textSection('previous-checkpoint', input.previousCheckpoint ?? null),
      textSection('deterministic-facts', input.facts ?? []),
      textSection('image-index', input.images ?? []),
      textSection('session-transcript', input.transcript ?? [])
    ]
  }
}

export const agentSessionCompactionDefinition: SingleAgentDefinition = {
  id: AGENT_SESSION_COMPACT_ID,
  version: AGENT_SESSION_COMPACT_VERSION,
  kind: 'single',
  systemPrompt: COMPACTION_SYSTEM_PROMPT,
  allowedTools: [],
  outputSchema: agentSessionSummaryOutputSchema,
  proposalSchema: 'agent-session-summary/1',
  ambiguityHandling: 'fail_with_questions',
  projection: compactionProjection,
  limits: {
    // 四段输入各截到 64k 字符，保留显式上限兜底避免总输入逼近模型窗口。
    contextBudgetTokens: 96_000
  }
}

/** 域级清单：核心定义只有这两条，新增前先确认它真的不依赖任何领域快照。 */
export const coreAgentDefinitions: readonly SingleAgentDefinition[] = [
  agentDebugChatDefinition,
  agentSessionCompactionDefinition
]
