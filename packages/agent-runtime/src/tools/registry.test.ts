import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { defineTool } from './definition'
import { createToolRegistry, type PrepareInput } from './registry'
import { AgentRuntimeError } from '../contracts'

const echoExecute = vi.fn(async (input: { text: string }) => ({ text: input.text }))
const echo = defineTool(
  {
    id: 'test.echo',
    version: '1.0.0',
    description: '回声工具',
    inputSchema: z.object({ text: z.string().min(1) }).strict(),
    outputSchema: z.object({ text: z.string() }).strict(),
    sideEffect: 'none',
    approval: 'never',
    timeoutMs: 5000,
    maxOutputBytes: 1024,
    concurrency: 'safe'
  },
  echoExecute
)

function context() {
  return {
    runId: 'arun_1',
    callId: 'call_1',
    signal: new AbortController().signal,
    clock: { now: () => 1 },
    budget: { remainingContextTokens: 16_000 }
  }
}

function registryWith(handle = echo) {
  const registry = createToolRegistry()
  registry.register(handle)
  return registry
}

async function run(registry: ReturnType<typeof createToolRegistry>, input: PrepareInput) {
  const prepared = registry.prepare(input)
  if (!prepared.ok) return prepared
  return registry.executePrepared(prepared.call, context())
}

describe('ToolRegistry', () => {
  it('never exposes execute on the registration handle', () => {
    expect('execute' in echo).toBe(false)
    expect(Object.isFrozen(echo)).toBe(true)
  })

  it('lists only whitelisted tools', () => {
    const registry = registryWith()
    expect(registry.listFor(['test.echo']).map((spec) => spec.id)).toEqual(['test.echo'])
    expect(registry.listFor([])).toEqual([])
  })

  it('prepare returns a frozen call with hashes without running the implementation', () => {
    const registry = registryWith()
    const prepared = registry.prepare({
      toolId: 'test.echo',
      version: '1.0.0',
      argumentsJson: JSON.stringify({ text: 'hi' }),
      allowedTools: ['test.echo']
    })
    expect(prepared.ok).toBe(true)
    if (prepared.ok) {
      expect(prepared.call.parsedInput).toEqual({ text: 'hi' })
      expect(prepared.call.inputHash).toMatch(/^[0-9a-f]{64}$/)
      expect(prepared.call.schemaHash).toMatch(/^[0-9a-f]{64}$/)
      expect(Object.isFrozen(prepared.call)).toBe(true)
    }
    expect(echoExecute).not.toHaveBeenCalled()
  })

  it('executes a prepared call and returns the output hash', async () => {
    const registry = registryWith()
    const outcome = await run(registry, {
      toolId: 'test.echo',
      version: '1.0.0',
      argumentsJson: JSON.stringify({ text: 'hi' }),
      allowedTools: ['test.echo']
    })
    expect(outcome).toMatchObject({ ok: true, output: { text: 'hi' } })
  })

  it('refuses to execute a forged prepared call', async () => {
    const registry = registryWith()
    const outcome = await registry.executePrepared({ parsedInput: { text: 'hi' } } as never, context())
    expect(outcome).toMatchObject({ ok: false, code: 'TOOL_PREPARED_INVALID' })
  })

  it('rejects unknown handles', () => {
    const registry = createToolRegistry()
    expect(() => registry.register({ id: 'x', version: '1.0.0' })).toThrowError(/TOOL_HANDLE_INVALID/)
  })

  it('rejects whitelist violations before parsing', () => {
    const registry = registryWith()
    expect(
      registry.prepare({
        toolId: 'test.echo',
        version: '1.0.0',
        argumentsJson: 'not json',
        allowedTools: []
      })
    ).toMatchObject({ ok: false, code: 'AGENT_TOOL_NOT_ALLOWED' })
  })

  it('rejects malformed arguments and non-JSON before execution', () => {
    const registry = registryWith()
    expect(
      registry.prepare({
        toolId: 'test.echo',
        version: '1.0.0',
        argumentsJson: '{"text":1}',
        allowedTools: ['test.echo']
      })
    ).toMatchObject({ ok: false, code: 'TOOL_INPUT_INVALID' })
    expect(
      registry.prepare({
        toolId: 'test.echo',
        version: '1.0.0',
        argumentsJson: 'not json',
        allowedTools: ['test.echo']
      })
    ).toMatchObject({ ok: false, code: 'TOOL_INPUT_INVALID' })
  })

  it('fails closed when a host hook throws', async () => {
    const registry = registryWith()
    registry.attachHostHooks({
      onPreExecute: async () => {
        throw new Error('metrics sink down')
      }
    })
    const outcome = await run(registry, {
      toolId: 'test.echo',
      version: '1.0.0',
      argumentsJson: JSON.stringify({ text: 'hi' }),
      allowedTools: ['test.echo']
    })
    expect(outcome).toMatchObject({ ok: false, code: 'TOOL_EXECUTION_BLOCKED' })
  })

  it('applies the timeout to pre-execute hooks', async () => {
    const gatedExecute = vi.fn(async () => ({}))
    const gated = defineTool(
      {
        id: 'test.hook_hang',
        version: '1.0.0',
        description: 'hook hang',
        inputSchema: z.object({}),
        outputSchema: z.object({}),
        sideEffect: 'workspace-write',
        approval: 'never',
        timeoutMs: 10,
        maxOutputBytes: 1024,
        concurrency: 'safe'
      },
      gatedExecute
    )
    const registry = registryWith(gated)
    registry.attachHostHooks({
      onPreExecute: () => new Promise<void>(() => {})
    })
    const outcome = await run(registry, {
      toolId: 'test.hook_hang',
      version: '1.0.0',
      argumentsJson: '{}',
      allowedTools: ['test.hook_hang']
    })
    expect(outcome).toMatchObject({ ok: false, code: 'TOOL_TIMEOUT', unknownOutcome: true })
    expect(gatedExecute).not.toHaveBeenCalled()
  })

  it('preserves AgentRuntimeError codes thrown by tool bodies', async () => {
    const throwing = defineTool(
      {
        id: 'test.throw',
        version: '1.0.0',
        description: 'throw',
        inputSchema: z.object({}),
        outputSchema: z.object({}),
        sideEffect: 'none',
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe'
      },
      async () => {
        throw new AgentRuntimeError('AGENT_ASK_TIMED_OUT')
      }
    )
    const registry = registryWith(throwing)
    const outcome = await run(registry, {
      toolId: 'test.throw',
      version: '1.0.0',
      argumentsJson: '{}',
      allowedTools: ['test.throw']
    })
    expect(outcome).toMatchObject({ ok: false, code: 'AGENT_ASK_TIMED_OUT' })
  })

  it('aborts the tool signal on timeout and flags side-effect uncertainty', async () => {
    let observed: AbortSignal | null = null
    const slow = defineTool(
      {
        id: 'test.slow',
        version: '1.0.0',
        description: 'slow',
        inputSchema: z.object({}),
        outputSchema: z.object({}),
        sideEffect: 'external',
        approval: 'never',
        timeoutMs: 10,
        maxOutputBytes: 1024,
        concurrency: 'safe'
      },
      async (_input, context) => {
        observed = context.signal
        await new Promise((resolve) => context.signal.addEventListener('abort', resolve, { once: true }))
        return {}
      }
    )
    const registry = registryWith(slow)
    const outcome = await run(registry, {
      toolId: 'test.slow',
      version: '1.0.0',
      argumentsJson: '{}',
      allowedTools: ['test.slow']
    })
    expect(outcome).toMatchObject({ ok: false, code: 'TOOL_TIMEOUT', unknownOutcome: true })
    expect((observed as AbortSignal | null)?.aborted).toBe(true)
  })

  it('rejects outputs larger than maxOutputBytes', async () => {
    const huge = defineTool(
      {
        id: 'test.huge',
        version: '1.0.0',
        description: 'huge',
        inputSchema: z.object({}),
        outputSchema: z.object({ text: z.string() }),
        sideEffect: 'none',
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: 8,
        concurrency: 'safe'
      },
      async () => ({ text: 'x'.repeat(100) })
    )
    const registry = registryWith(huge)
    const outcome = await run(registry, {
      toolId: 'test.huge',
      version: '1.0.0',
      argumentsJson: '{}',
      allowedTools: ['test.huge']
    })
    expect(outcome).toMatchObject({ ok: false, code: 'TOOL_OUTPUT_INVALID' })
  })

  it('returns TOOL_OUTPUT_INVALID for outputs that cannot be serialized', async () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular
    const cyclic = defineTool(
      {
        id: 'test.cyclic',
        version: '1.0.0',
        description: 'cyclic',
        inputSchema: z.object({}),
        outputSchema: z.unknown(),
        sideEffect: 'none',
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe'
      },
      async () => circular
    )
    const registry = registryWith(cyclic)
    const outcome = await run(registry, {
      toolId: 'test.cyclic',
      version: '1.0.0',
      argumentsJson: '{}',
      allowedTools: ['test.cyclic']
    })
    expect(outcome).toMatchObject({ ok: false, code: 'TOOL_OUTPUT_INVALID' })
  })
})
