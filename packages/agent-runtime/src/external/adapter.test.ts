import { describe, expect, it } from 'vitest'
import { externalRunSummarySchema, type ExternalRunSummary } from '@agent2live/contracts'
import { z } from 'zod'
import {
  createExternalAgentRegistry,
  type ExternalAgentAdapter,
  type ExternalAgentRegistryEntry
} from './adapter'

function fakeAdapter(id: string): ExternalAgentAdapter {
  return {
    id,
    async start() {
      return { externalRunId: `xrun_${id}` }
    },
    async awaitTerminal() {
      return { status: 'completed', output: { ok: true }, costUsd: null, durationMs: 1 }
    },
    async interrupt() {}
  }
}

function entryOf(
  adapter: ExternalAgentAdapter,
  resultSchema = 'external-result/1'
): ExternalAgentRegistryEntry {
  return { adapter, outputSchema: z.object({ ok: z.boolean() }), resultSchema }
}

describe('createExternalAgentRegistry', () => {
  it('resolves a registered adapter with its output contract', () => {
    const entry = entryOf(fakeAdapter('codex'))
    const registry = createExternalAgentRegistry([entry])
    expect(registry.get('codex')).toBe(entry)
  })

  it('returns null for an unregistered id', () => {
    const registry = createExternalAgentRegistry([entryOf(fakeAdapter('codex'))])
    expect(registry.get('claude')).toBeNull()
  })

  it('keeps the last entry when the same adapter id is registered twice', () => {
    const first = entryOf(fakeAdapter('codex'), 'external-result/1')
    const second = entryOf(fakeAdapter('codex'), 'external-result/2')
    const registry = createExternalAgentRegistry([first, second])
    expect(registry.get('codex')?.resultSchema).toBe('external-result/2')
  })
})

describe('ExternalRunSummary', () => {
  it('matches the contracts summary schema', () => {
    const summary: ExternalRunSummary = {
      externalRunId: 'xrun_1',
      status: 'completed',
      outputHash: 'a'.repeat(64),
      costUsd: 0.25,
      durationMs: 120
    }
    expect(externalRunSummarySchema.safeParse(summary).success).toBe(true)
  })
})
