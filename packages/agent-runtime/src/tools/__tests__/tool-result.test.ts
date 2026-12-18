import { describe, expect, it } from 'vitest'
import { createToolRegistry } from '../registry'
import { createToolResultReadTool } from '../tool-result'

function context() {
  return {
    runId: 'arun_1',
    callId: 'call_read',
    signal: new AbortController().signal,
    clock: { now: () => 1000 },
    budget: { remainingContextTokens: 100_000 },
    snapshot: null
  }
}

describe('agent.tool_result.read', () => {
  it('reads the durable result for a call in the current run', async () => {
    const registry = createToolRegistry()
    registry.register(
      createToolResultReadTool({
        async read(runId, callId) {
          expect([runId, callId]).toEqual(['arun_1', 'call_large'])
          return { value: 'restored' }
        }
      })
    )
    const prepared = registry.prepare({
      toolId: 'agent.tool_result.read',
      version: '1.0.0',
      argumentsJson: '{"callId":"call_large"}',
      allowedTools: ['agent.tool_result.read']
    })
    if (!prepared.ok) throw new Error(prepared.code)
    await expect(registry.executePrepared(prepared.call, context())).resolves.toMatchObject({
      ok: true,
      output: { callId: 'call_large', result: { value: 'restored' } }
    })
  })

  it('fails closed when the call does not belong to the run', async () => {
    const registry = createToolRegistry()
    registry.register(
      createToolResultReadTool({
        async read() {
          return null
        }
      })
    )
    const prepared = registry.prepare({
      toolId: 'agent.tool_result.read',
      version: '1.0.0',
      argumentsJson: '{"callId":"missing"}',
      allowedTools: ['agent.tool_result.read']
    })
    if (!prepared.ok) throw new Error(prepared.code)
    await expect(registry.executePrepared(prepared.call, context())).resolves.toMatchObject({
      ok: false,
      code: 'TOOL_NOT_FOUND'
    })
  })
})
