import { describe, expect, it } from 'vitest'
import { validateAgentDefinition } from '@agent2live/agent-runtime'
import { AGENT_SESSION_COMPACT_ID, agentSessionCompactionDefinition } from './session-compaction'

describe('agentSessionCompactionDefinition', () => {
  it('declares a tool-free structured summary definition', () => {
    expect(agentSessionCompactionDefinition).toMatchObject({
      id: AGENT_SESSION_COMPACT_ID,
      version: '1.0.0',
      executionMode: 'model',
      allowedTools: [],
      proposalSchema: 'agent-session-summary/1',
      ambiguityPolicy: 'fail_with_questions',
      limits: {
        maxSteps: 1,
        maxToolCalls: 0,
        contextBudgetTokens: 96_000
      }
    })
    expect(validateAgentDefinition(agentSessionCompactionDefinition)).toEqual([])
  })

  it('forbids tools, invented facts and image inputs in the system policy', () => {
    expect(agentSessionCompactionDefinition.systemPolicy).toContain('Do not call tools')
    expect(agentSessionCompactionDefinition.systemPolicy).toContain('Do not invent')
    expect(agentSessionCompactionDefinition.systemPolicy).toContain('images are not available')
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
