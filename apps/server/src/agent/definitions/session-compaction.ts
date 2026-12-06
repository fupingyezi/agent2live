import { agentSessionSummaryOutputSchema } from '@agent2live/contracts'
import type { AgentDefinition, ContextSection } from '@agent2live/agent-runtime'

export const AGENT_SESSION_COMPACT_ID = 'agent.session.compact'

export const AGENT_SESSION_COMPACT_VERSION = '1.0.0'

const SUMMARY_INPUT_SECTION_CHARS = 64_000

const SYSTEM_POLICY = [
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

const projection = {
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

export const agentSessionCompactionDefinition: AgentDefinition = {
  id: AGENT_SESSION_COMPACT_ID,
  version: AGENT_SESSION_COMPACT_VERSION,
  executionMode: 'model',
  systemPolicy: SYSTEM_POLICY,
  allowedTools: [],
  outputSchema: agentSessionSummaryOutputSchema,
  proposalSchema: 'agent-session-summary/1',
  ambiguityPolicy: 'fail_with_questions',
  projection,
  limits: {
    maxSteps: 1,
    maxWallTimeMs: 120_000,
    maxToolCalls: 0,
    contextBudgetTokens: 96_000
  }
}
