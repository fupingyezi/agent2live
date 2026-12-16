import type { AgentRunStatus } from '@agent2live/contracts'

export const AGENT_STATUS_TRANSITIONS: Record<AgentRunStatus, readonly AgentRunStatus[]> = {
  queued: ['running', 'cancelled', 'failed'],
  running: [
    'waiting_user',
    'waiting_approval',
    'waiting_child',
    'completed',
    'failed',
    'cancelled',
    'unknown_outcome'
  ],
  waiting_user: ['running', 'cancelled', 'failed'],
  waiting_approval: ['running', 'cancelled', 'unknown_outcome', 'failed'],
  waiting_child: ['running', 'cancelled', 'unknown_outcome', 'failed'],
  completed: [],
  failed: [],
  cancelled: [],
  unknown_outcome: []
}

export function canTransition(from: AgentRunStatus, to: AgentRunStatus): boolean {
  return AGENT_STATUS_TRANSITIONS[from].includes(to)
}
