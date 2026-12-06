import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { AgentDefinition } from '@agent2live/agent-runtime'
import { live2dAgentDefinitions } from '../live2d/agent-definitions'
import { lintAgentPrompts } from './prompt-lint'
import { artworkAgentDefinitions } from '../artwork/agent-definitions'
import { agentDebugChatDefinition, agentSessionCompactionDefinition } from './agent-definitions'

function definition(systemPolicy: string): AgentDefinition {
  return {
    id: 'test.prompt',
    version: '1.0.0',
    kind: 'single',
    systemPolicy,
    allowedTools: [],
    outputSchema: z.object({ ok: z.boolean() }),
    proposalSchema: 'test/1',
    ambiguityPolicy: 'fail_with_questions',
    projection: null,
    limits: { maxSteps: 1, maxWallTimeMs: 1000, maxToolCalls: 0 }
  }
}

describe('lintAgentPrompts', () => {
  it('reports an exact duplicate and a repeated prefix', () => {
    const issues = lintAgentPrompts([
      definition(
        [
          'The JSON prompt value must be written entirely in Simplified Chinese.',
          'The JSON prompt value must be written entirely in Simplified Chinese.',
          'Preserve identity details.',
          'Preserve identity details. Keep established proper nouns.'
        ].join('\n')
      )
    ])
    expect(issues).toHaveLength(2)
    expect(issues.every((issue) => issue.kind === 'duplicate_sentence')).toBe(true)
  })

  it('ignores distinct adjacent requirements', () => {
    expect(
      lintAgentPrompts([
        definition('Keep locked layers unchanged.\nUse the current selection as the edit boundary.')
      ])
    ).toEqual([])
  })

  it('keeps every registered production prompt free of adjacent duplicates', () => {
    expect(
      lintAgentPrompts([
        ...artworkAgentDefinitions,
        agentDebugChatDefinition,
        agentSessionCompactionDefinition,
        ...live2dAgentDefinitions
      ])
    ).toEqual([])
  })
})
