import { describe, expect, it } from 'vitest'
import { validateAgentDefinition } from '@agent2live/agent-runtime'
import {
  AGENT_DEBUG_CHAT_ID,
  AGENT_DEBUG_CHAT_VERSION,
  AGENT_SESSION_COMPACT_ID,
  agentDebugChatDefinition,
  agentSessionCompactionDefinition,
  coreAgentDefinitions
} from '../agent-definitions'

describe('coreAgentDefinitions', () => {
  it('lists exactly the domain-independent definitions', () => {
    expect(coreAgentDefinitions.map((definition) => definition.id)).toEqual([
      AGENT_DEBUG_CHAT_ID,
      AGENT_SESSION_COMPACT_ID
    ])
  })
})

describe('agentDebugChatDefinition', () => {
  it('declares a conversational model run with structured follow-up questions', () => {
    expect(agentDebugChatDefinition).toMatchObject({
      id: AGENT_DEBUG_CHAT_ID,
      version: AGENT_DEBUG_CHAT_VERSION,
      kind: 'single',
      allowedTools: expect.arrayContaining([
        'agent.ask_user',
        'clock.now',
        'calc.eval',
        'system.get_context',
        'web.search',
        'files.read',
        'task.create',
        'sandbox.execute_script'
      ]),
      mcpServers: ['a2l-utilities'],
      ambiguityHandling: 'ask'
    })
    expect(validateAgentDefinition(agentDebugChatDefinition)).toEqual([])
    expect(agentDebugChatDefinition.systemPrompt).toContain('User-facing fields')
    expect(agentDebugChatDefinition.systemPrompt).toContain('Lead with the outcome')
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

describe('agentSessionCompactionDefinition', () => {
  it('declares a tool-free structured summary definition', () => {
    expect(agentSessionCompactionDefinition).toMatchObject({
      id: AGENT_SESSION_COMPACT_ID,
      version: '1.0.0',
      kind: 'single',
      allowedTools: [],
      proposalSchema: 'agent-session-summary/1',
      ambiguityHandling: 'fail_with_questions',
      limits: {
        contextBudgetTokens: 96_000
      }
    })
    expect(validateAgentDefinition(agentSessionCompactionDefinition)).toEqual([])
  })

  it('forbids tools, invented facts and image inputs in the system prompt', () => {
    expect(agentSessionCompactionDefinition.systemPrompt).toContain('Do not call tools')
    expect(agentSessionCompactionDefinition.systemPrompt).toContain('Do not invent')
    expect(agentSessionCompactionDefinition.systemPrompt).toContain('images are not available')
  })

  it('rejects empty and unknown summary output', () => {
    expect(() =>
      agentSessionCompactionDefinition.outputSchema.parse({
        schemaVersion: 'agent-session-summary/1',
        summary: '',
        openQuestions: [],
        nextStep: null
      })
    ).toThrow()
    expect(() =>
      agentSessionCompactionDefinition.outputSchema.parse({
        schemaVersion: 'agent-session-summary/1',
        summary: 'ok',
        openQuestions: [],
        nextStep: null,
        extra: true
      })
    ).toThrow()
  })

  it('does not apply the 12k output limit to the summary transcript input', () => {
    const transcript = [{ role: 'user', text: 'x'.repeat(20_000) }]
    const sections = agentSessionCompactionDefinition.projection!.project({
      snapshot: {
        previousCheckpoint: null,
        facts: [],
        images: [],
        transcript
      },
      steers: [],
      injected: []
    })
    const transcriptSection = sections.find((section) => section.id === 'session-transcript')

    expect(transcriptSection?.text.length).toBeGreaterThan(12_000)
    expect(transcriptSection?.text).toContain('x'.repeat(20_000))
  })
})
