import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { defineTool } from '../definition'
import { createToolRegistry } from '../registry'

describe('createToolRegistry host hooks', () => {
  it('attaches host hooks at construction and runs them around execution', async () => {
    const onPreExecute = vi.fn(async () => undefined)
    const onPostExecute = vi.fn(async () => undefined)
    const tool = defineTool(
      {
        id: 'test.hooked',
        version: '1.0.0',
        description: 'hooked',
        inputSchema: z.object({}),
        outputSchema: z.object({ ok: z.boolean() }),
        sideEffect: 'none',
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe'
      },
      async () => ({ ok: true })
    )
    const registry = createToolRegistry([{ onPreExecute, onPostExecute }])
    registry.register(tool)

    const prepared = registry.prepare({
      toolId: 'test.hooked',
      version: '1.0.0',
      argumentsJson: '{}',
      allowedTools: ['test.hooked']
    })
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    const outcome = await registry.executePrepared(prepared.call, {
      runId: 'arun_1',
      callId: 'call_1',
      signal: new AbortController().signal,
      clock: { now: () => 1 },
      budget: { remainingContextTokens: 16_000 }
    })

    expect(outcome).toMatchObject({ ok: true, output: { ok: true } })
    expect(onPreExecute).toHaveBeenCalledTimes(1)
    expect(onPostExecute).toHaveBeenCalledTimes(1)
  })
})
