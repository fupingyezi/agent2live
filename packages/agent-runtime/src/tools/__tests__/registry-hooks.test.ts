import { staticToolUI } from '../../operations/presentation'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { defineTool } from '../definition'
import { createToolRegistry } from '../registry'

describe('createToolRegistry host hooks', () => {
  it('attaches host hooks at construction and runs them around execution', async () => {
    const preExecute = vi.fn(async () => undefined)
    const postExecute = vi.fn(async () => undefined)
    const tool = defineTool({
      id: 'test.hooked',
      ui: staticToolUI('other', '测试工具'),
      version: '1.0.0',
      description: 'hooked',
      inputSchema: z.object({}),
      outputSchema: z.object({ ok: z.boolean() }),
      sideEffect: 'none',
      approval: 'never',
      timeoutMs: 1000,
      maxOutputBytes: 1024,
      concurrency: 'safe',
      execute: async () => ({ ok: true })
    })
    const registry = createToolRegistry([{ preExecute, postExecute }])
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
      budget: { remainingContextTokens: 16_000 },
      snapshot: null
    })

    expect(outcome).toMatchObject({ ok: true, output: { ok: true } })
    expect(preExecute).toHaveBeenCalledTimes(1)
    expect(postExecute).toHaveBeenCalledTimes(1)
  })
})
