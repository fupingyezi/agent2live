import { describe, expect, it } from 'vitest'
import { validateAgentDefinition } from '@agent2live/agent-runtime'
import { AGENT_DEBUG_CHAT_ID, AGENT_DEBUG_CHAT_VERSION, agentDebugChatDefinition } from './agent-debug-chat'

describe('agentDebugChatDefinition', () => {
  it('declares a conversational model run with structured follow-up questions', () => {
    expect(agentDebugChatDefinition).toMatchObject({
      id: AGENT_DEBUG_CHAT_ID,
      version: AGENT_DEBUG_CHAT_VERSION,
      executionMode: 'model',
      allowedTools: ['agent.ask_user'],
      ambiguityPolicy: 'ask'
    })
    expect(validateAgentDefinition(agentDebugChatDefinition)).toEqual([])
  })

  it('projects the current message and optional debug instructions', () => {
    const sections = agentDebugChatDefinition.projection!.project({
      snapshot: {
        message: '继续调整眼睛',
        instructions: '只回答诊断结论'
      },
      steers: [],
      injected: []
    })

    expect(sections).toMatchObject([
      { id: 'debug-instructions', kind: 'summary', text: '只回答诊断结论' },
      { id: 'user-message', kind: 'summary', text: '继续调整眼睛' }
    ])
    expect(() =>
      agentDebugChatDefinition.projection!.project({
        snapshot: { message: '   ' },
        steers: [],
        injected: []
      })
    ).toThrow()
  })

  it('accepts only a non-empty debug message payload', () => {
    expect(agentDebugChatDefinition.outputSchema.parse({ message: 'ok' })).toEqual({
      message: 'ok'
    })
    expect(() => agentDebugChatDefinition.outputSchema.parse({ message: '' })).toThrow()
    expect(() => agentDebugChatDefinition.outputSchema.parse({ message: 'ok', extra: true })).toThrow()
  })
})
