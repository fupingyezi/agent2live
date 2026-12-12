import { describe, expect, it } from 'vitest'
import { externalRunSummarySchema, type ExternalRunSummary } from '@agent2live/contracts'
import { z } from 'zod'
import {
  createExternalAgentRegistry,
  type ExternalAgentAdapter,
  type ExternalAgentRegistryEntry
} from '../adapter'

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

  it('rejects a duplicate adapter id as a configuration error', () => {
    const first = entryOf(fakeAdapter('codex'), 'external-result/1')
    const second = entryOf(fakeAdapter('codex'), 'external-result/2')
    let caught: unknown
    try {
      createExternalAgentRegistry([first, second])
    } catch (error) {
      caught = error
    }
    expect(caught).toMatchObject({
      code: 'SYS_INTERNAL',
      details: { reason: 'EXTERNAL_AGENT_DUPLICATE', externalAgentId: 'codex' }
    })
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
