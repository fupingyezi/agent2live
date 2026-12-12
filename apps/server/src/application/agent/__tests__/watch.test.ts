import { describe, expect, it } from 'vitest'
import type { AgentRunRecord } from '@agent2live/agent-runtime'
import { watchAgentRunUntilTerminal } from '../watch'

function run(status: AgentRunRecord['status']): AgentRunRecord {
  return { id: 'arun_watch', status } as AgentRunRecord
}

describe('watchAgentRunUntilTerminal', () => {
  it('keeps waiting through user and approval suspension states', async () => {
    const statuses = ['running', 'waiting_approval', 'waiting_user', 'completed'] as const
    let index = 0
    let now = 0
    const pending: string[] = []

    const result = await watchAgentRunUntilTerminal({
      runId: 'arun_watch',
      maxWallTimeMs: 1_000,
      now: () => now,
      delay: async () => {
        now += 10
      },
      getRun: async () => run(statuses[index++] ?? 'completed'),
      onPending: (current) => {
        pending.push(current.status)
      }
    })

    expect(result).toEqual({ kind: 'terminal', run: run('completed') })
    expect(pending).toEqual(['running', 'waiting_approval', 'waiting_user'])
  })

  it('returns a deadline result without rewriting the run', async () => {
    let now = 0
    const result = await watchAgentRunUntilTerminal({
      runId: 'arun_watch',
      maxWallTimeMs: 50,
      now: () => now,
      delay: async () => {
        now += 100
      },
      getRun: async () => run('waiting_approval')
    })

    expect(result).toEqual({ kind: 'deadline' })
  })

  it('returns missing when the run disappears', async () => {
    const result = await watchAgentRunUntilTerminal({
      runId: 'arun_watch',
      maxWallTimeMs: 1_000,
      getRun: async () => null
    })

    expect(result).toEqual({ kind: 'missing' })
  })
})
