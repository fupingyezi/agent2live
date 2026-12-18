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
    const pending: string[] = []

    const result = await watchAgentRunUntilTerminal({
      runId: 'arun_watch',
      delay: async () => undefined,
      getRun: async () => run(statuses[index++] ?? 'completed'),
      onPending: (current) => {
        pending.push(current.status)
      }
    })

    expect(result).toEqual({ kind: 'terminal', run: run('completed') })
    expect(pending).toEqual(['running', 'waiting_approval', 'waiting_user'])
  })

  it('keeps polling a long-running task without a deadline', async () => {
    let polls = 0
    const result = await watchAgentRunUntilTerminal({
      runId: 'arun_watch',
      delay: async () => undefined,
      getRun: async () => {
        polls += 1
        return polls >= 5 ? run('completed') : run('running')
      }
    })

    expect(result).toEqual({ kind: 'terminal', run: run('completed') })
    expect(polls).toBe(5)
  })

  it('returns missing when the run disappears', async () => {
    const result = await watchAgentRunUntilTerminal({
      runId: 'arun_watch',
      getRun: async () => null
    })

    expect(result).toEqual({ kind: 'missing' })
  })
})
