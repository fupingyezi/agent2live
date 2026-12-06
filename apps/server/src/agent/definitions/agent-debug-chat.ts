import { z } from 'zod'
import type { AgentDefinition } from '@agent2live/agent-runtime'

export const AGENT_DEBUG_CHAT_ID = 'agent.debug.chat'

export const AGENT_DEBUG_CHAT_VERSION = '1.0.0'

const debugContextSchema = z
  .object({
    message: z.string().trim().min(1).max(20_000),
    instructions: z.string().trim().min(1).max(4_000).optional()
  })
  .strict()

const SYSTEM_POLICY = [
  'You are the Agent2Live Agent debug conversation assistant.',
  'Answer only from the supplied debug context and Session history.',
  'When a missing fact makes the answer ambiguous, use agent.ask_user instead of guessing.',
  'Do not claim that a tool ran, a candidate was applied, or a project changed unless that event is present in the provided history.',
  'Return exactly one JSON object with a non-empty message field and no markdown or surrounding text.'
].join('\n')

export const agentDebugChatDefinition: AgentDefinition = {
  id: AGENT_DEBUG_CHAT_ID,
  version: AGENT_DEBUG_CHAT_VERSION,
  executionMode: 'model',
  systemPolicy: SYSTEM_POLICY,
  allowedTools: ['agent.ask_user'],
  outputSchema: z
    .object({
      message: z.string().trim().min(1).max(20_000)
    })
    .strict(),
  proposalSchema: 'agent-debug-chat/1',
  ambiguityPolicy: 'ask',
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
    maxSteps: 2,
    maxWallTimeMs: 120_000,
    maxToolCalls: 1,
    contextBudgetTokens: 32_000
  }
}
