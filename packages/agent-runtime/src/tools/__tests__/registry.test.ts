import { staticToolUI } from '../../operations/presentation'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { defineTool, toolSpecOf, type ToolSpecification } from '../definition'
import { createToolRegistry, type PrepareInput } from '../registry'
import { AgentRuntimeError } from '../../agent/errors'

const echoExecute = vi.fn(async (input: { text: string }) => ({ text: input.text }))
const echo = defineTool({
  id: 'test.echo',
  ui: staticToolUI('other', '测试工具'),
  version: '1.0.0',
  description: '回声工具',
  inputSchema: z.object({ text: z.string().min(1) }).strict(),
  outputSchema: z.object({ text: z.string() }).strict(),
  sideEffect: 'none',
  approval: 'never',
  timeoutMs: 5000,
  maxOutputBytes: 1024,
  concurrency: 'safe',
  execute: echoExecute
})

function context() {
  return {
    runId: 'arun_1',
    callId: 'call_1',
    signal: new AbortController().signal,
    clock: { now: () => 1 },
    budget: { remainingContextTokens: 16_000 },
    snapshot: null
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

  it('freezes a copy of the specification and not the caller object', () => {
    const spec: ToolSpecification = {
      id: 'test.copy',
      ui: staticToolUI('other', '测试工具'),
      version: '1.0.0',
      description: 'copy',
      inputSchema: z.object({}),
      outputSchema: z.object({}),
      sideEffect: 'none',
      approval: 'never',
      timeoutMs: 1000,
      maxOutputBytes: 1024,
      concurrency: 'safe'
    }
    const handle = defineTool({ ...spec, execute: async () => ({}) })
    expect(Object.isFrozen(handle)).toBe(true)
    expect(Object.isFrozen(spec)).toBe(false)
  })

  it('lists only whitelisted tools', () => {
    const registry = registryWith()
    expect(registry.listFor(['test.echo']).map((spec) => spec.id)).toEqual(['test.echo'])
    expect(registry.listFor([])).toEqual([])
  })

  it('derives the model tool schema from the runtime zod contract', () => {
    const schema = z
      .object({
        mode: z.enum(['a', 'b']),
        count: z.number().int().positive()
      })
      .strict()
    const handle = defineTool({
      id: 'test.schema',
      ui: staticToolUI('other', '测试工具'),
      version: '1.0.0',
      description: 'schema',
      inputSchema: schema,
      outputSchema: z.object({}),
      sideEffect: 'none',
      approval: 'never',
      timeoutMs: 1000,
      maxOutputBytes: 1024,
      concurrency: 'safe',
      execute: async () => ({})
    })
    const spec = toolSpecOf(registryWith(handle).resolve('test.schema')!)
    expect(spec.parametersJson).toMatchObject({
      type: 'object',
      properties: {
        mode: { enum: ['a', 'b'] },
        count: { type: 'integer' }
      },
      required: ['mode', 'count'],
      additionalProperties: false
    })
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
      expect(prepared.call.sideEffect).toBe('none')
      expect(prepared.call.approval).toBe('never')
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
    expect(outcome).toMatchObject({
      ok: true,
      output: { text: 'hi' },
      outputHash: expect.stringMatching(/^[0-9a-f]{64}$/)
    })
  })

  it('refuses to execute a forged prepared call', async () => {
    const registry = registryWith()
    const forged = {
      toolId: 'test.echo',
      toolVersion: '1.0.0',
      sideEffect: 'none' as const,
      approval: 'never' as const,
      scope: undefined,
      parsedInput: { text: 'hi' },
      inputHash: 'a'.repeat(64),
      schemaHash: 'b'.repeat(64)
    }
    const outcome = await registry.executePrepared(forged, context())
    expect(outcome).toMatchObject({ ok: false, code: 'TOOL_PREPARED_INVALID' })
  })

  it('rejects unknown handles', () => {
    const registry = createToolRegistry()
    expect(() => registry.register({ id: 'x', version: '1.0.0' })).toThrowError(/TOOL_HANDLE_INVALID/)
  })

  it('rejects duplicate id@version registrations', () => {
    const registry = registryWith()
    const duplicate = defineTool({
      id: 'test.echo',
      ui: staticToolUI('other', '测试工具'),
      version: '1.0.0',
      description: '回声工具副本',
      inputSchema: z.object({ text: z.string() }),
      outputSchema: z.object({ text: z.string() }),
      sideEffect: 'none',
      approval: 'never',
      timeoutMs: 5000,
      maxOutputBytes: 1024,
      concurrency: 'safe',
      execute: async (input) => input
    })
    expect(() => registry.register(duplicate)).toThrowError(/TOOL_DUPLICATE/)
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

  it('rejects non-canonicalizable arguments without throwing', () => {
    const numeric = defineTool({
      id: 'test.numeric_input',
      ui: staticToolUI('other', '测试工具'),
      version: '1.0.0',
      description: 'numeric input',
      inputSchema: z.object({ n: z.number() }),
      outputSchema: z.object({ n: z.number() }),
      sideEffect: 'none',
      approval: 'never',
      timeoutMs: 1000,
      maxOutputBytes: 1024,
      concurrency: 'safe',
      execute: async (input) => input
    })
    const registry = registryWith(numeric)
    expect(
      registry.prepare({
        toolId: 'test.numeric_input',
        version: '1.0.0',
        argumentsJson: '{"n":1e400}',
        allowedTools: ['test.numeric_input']
      })
    ).toMatchObject({ ok: false, code: 'TOOL_INPUT_INVALID' })
  })

  it('guards canonical hashing for inputs that admit non-finite numbers', () => {
    const permissive = defineTool({
      id: 'test.permissive_input',
      ui: staticToolUI('other', '测试工具'),
      version: '1.0.0',
      description: 'permissive input',
      inputSchema: z.unknown(),
      outputSchema: z.unknown(),
      sideEffect: 'none',
      approval: 'never',
      timeoutMs: 1000,
      maxOutputBytes: 1024,
      concurrency: 'safe',
      execute: async (input) => input
    })
    const registry = registryWith(permissive)
    expect(
      registry.prepare({
        toolId: 'test.permissive_input',
        version: '1.0.0',
        argumentsJson: '{"n":1e400}',
        allowedTools: ['test.permissive_input']
      })
    ).toMatchObject({ ok: false, code: 'TOOL_INPUT_INVALID' })
  })

  it('fails closed when a host hook throws', async () => {
    const registry = registryWith()
    registry.attachHostHooks({
      preExecute: async () => {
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

  it('fails closed when a post-execute hook throws', async () => {
    const registry = registryWith()
    registry.attachHostHooks({
      postExecute: async () => {
        throw new Error('audit sink down')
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
    const gated = defineTool({
      id: 'test.hook_hang',
      ui: staticToolUI('other', '测试工具'),
      version: '1.0.0',
      description: 'hook hang',
      inputSchema: z.object({}),
      outputSchema: z.object({}),
      sideEffect: 'workspace-write',
      approval: 'never',
      timeoutMs: 10,
      maxOutputBytes: 1024,
      concurrency: 'safe',
      execute: gatedExecute
    })
    const registry = registryWith(gated)
    registry.attachHostHooks({
      preExecute: () => new Promise<void>(() => {})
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

  it('applies the timeout to post-execute hooks', async () => {
    const gated = defineTool({
      id: 'test.post_hook_hang',
      ui: staticToolUI('other', '测试工具'),
      version: '1.0.0',
      description: 'post hook hang',
      inputSchema: z.object({}),
      outputSchema: z.object({}),
      sideEffect: 'none',
      approval: 'never',
      timeoutMs: 10,
      maxOutputBytes: 1024,
      concurrency: 'safe',
      execute: async () => ({})
    })
    const registry = registryWith(gated)
    registry.attachHostHooks({
      postExecute: () => new Promise<void>(() => {})
    })
    const outcome = await run(registry, {
      toolId: 'test.post_hook_hang',
      version: '1.0.0',
      argumentsJson: '{}',
      allowedTools: ['test.post_hook_hang']
    })
    expect(outcome).toMatchObject({ ok: false, code: 'TOOL_TIMEOUT' })
  })

  it('preserves AgentRuntimeError codes thrown by tool bodies', async () => {
    const throwing = defineTool({
      id: 'test.throw',
      ui: staticToolUI('other', '测试工具'),
      version: '1.0.0',
      description: 'throw',
      inputSchema: z.object({}),
      outputSchema: z.object({}),
      sideEffect: 'none',
      approval: 'never',
      timeoutMs: 1000,
      maxOutputBytes: 1024,
      concurrency: 'safe',
      execute: async () => {
        throw new AgentRuntimeError('AGENT_ASK_TIMED_OUT')
      }
    })
    const registry = registryWith(throwing)
    const outcome = await run(registry, {
      toolId: 'test.throw',
      version: '1.0.0',
      argumentsJson: '{}',
      allowedTools: ['test.throw']
    })
    expect(outcome).toMatchObject({ ok: false, code: 'AGENT_ASK_TIMED_OUT' })
  })

  it('treats TOOL_TIMEOUT from external or workspace-write tool bodies as an unknown outcome', async () => {
    for (const sideEffect of ['external', 'workspace-write'] as const) {
      const timingOut = defineTool({
        id: `test.timeout_${sideEffect}`,
        ui: staticToolUI('other', '测试工具'),
        version: '1.0.0',
        description: 'tool body reports its own timeout',
        inputSchema: z.object({}),
        outputSchema: z.object({}),
        sideEffect,
        approval: 'never',
        timeoutMs: 1000,
        maxOutputBytes: 1024,
        concurrency: 'safe',
        execute: async () => {
          throw new AgentRuntimeError('TOOL_TIMEOUT')
        }
      })
      const registry = registryWith(timingOut)
      const outcome = await run(registry, {
        toolId: `test.timeout_${sideEffect}`,
        version: '1.0.0',
        argumentsJson: '{}',
        allowedTools: [`test.timeout_${sideEffect}`]
      })
      expect(outcome, sideEffect).toMatchObject({
        ok: false,
        code: 'TOOL_TIMEOUT',
        unknownOutcome: true
      })
    }
  })

  it('keeps plain TOOL_TIMEOUT for read-only tool bodies', async () => {
    const timingOut = defineTool({
      id: 'test.timeout_read',
      ui: staticToolUI('other', '测试工具'),
      version: '1.0.0',
      description: 'read tool reports its own timeout',
      inputSchema: z.object({}),
      outputSchema: z.object({}),
      sideEffect: 'read',
      approval: 'never',
      timeoutMs: 1000,
      maxOutputBytes: 1024,
      concurrency: 'safe',
      execute: async () => {
        throw new AgentRuntimeError('TOOL_TIMEOUT')
      }
    })
    const registry = registryWith(timingOut)

    const outcome = await run(registry, {
      toolId: 'test.timeout_read',
      version: '1.0.0',
      argumentsJson: '{}',
      allowedTools: ['test.timeout_read']
    })

    expect(outcome).toMatchObject({ ok: false, code: 'TOOL_TIMEOUT' })
    expect((outcome as { unknownOutcome?: boolean }).unknownOutcome).toBeUndefined()
  })

  it('aborts the tool signal on timeout and flags side-effect uncertainty', async () => {
    let observed: AbortSignal | null = null
    const slow = defineTool({
      id: 'test.slow',
      ui: staticToolUI('other', '测试工具'),
      version: '1.0.0',
      description: 'slow',
      inputSchema: z.object({}),
      outputSchema: z.object({}),
      sideEffect: 'external',
      approval: 'never',
      timeoutMs: 10,
      maxOutputBytes: 1024,
      concurrency: 'safe',
      execute: async (_input, context) => {
        observed = context.signal
        await new Promise((resolve) => context.signal.addEventListener('abort', resolve, { once: true }))
        return {}
      }
    })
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

  it('propagates a pre-aborted caller signal to the tool and blocks execution', async () => {
    let observed: AbortSignal | null = null
    const cancellable = defineTool({
      id: 'test.cancellable',
      ui: staticToolUI('other', '测试工具'),
      version: '1.0.0',
      description: 'cancellable',
      inputSchema: z.object({}),
      outputSchema: z.object({}),
      sideEffect: 'none',
      approval: 'never',
      timeoutMs: 5000,
      maxOutputBytes: 1024,
      concurrency: 'safe',
      execute: async (_input, context) => {
        observed = context.signal
        if (context.signal.aborted) throw new Error('caller aborted')
        return {}
      }
    })
    const registry = registryWith(cancellable)
    const prepared = registry.prepare({
      toolId: 'test.cancellable',
      version: '1.0.0',
      argumentsJson: '{}',
      allowedTools: ['test.cancellable']
    })
    if (!prepared.ok) throw new Error('prepare should succeed')
    const caller = new AbortController()
    caller.abort()
    const outcome = await registry.executePrepared(prepared.call, { ...context(), signal: caller.signal })
    expect(outcome).toMatchObject({ ok: false, code: 'TOOL_EXECUTION_BLOCKED' })
    expect((observed as AbortSignal | null)?.aborted).toBe(true)
  })

  it('rejects outputs larger than maxOutputBytes', async () => {
    const huge = defineTool({
      id: 'test.huge',
      ui: staticToolUI('other', '测试工具'),
      version: '1.0.0',
      description: 'huge',
      inputSchema: z.object({}),
      outputSchema: z.object({ text: z.string() }),
      sideEffect: 'none',
      approval: 'never',
      timeoutMs: 1000,
      maxOutputBytes: 8,
      concurrency: 'safe',
      execute: async () => ({ text: 'x'.repeat(100) })
    })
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
    const cyclic = defineTool({
      id: 'test.cyclic',
      ui: staticToolUI('other', '测试工具'),
      version: '1.0.0',
      description: 'cyclic',
      inputSchema: z.object({}),
      outputSchema: z.unknown(),
      sideEffect: 'none',
      approval: 'never',
      timeoutMs: 1000,
      maxOutputBytes: 1024,
      concurrency: 'safe',
      execute: async () => circular
    })
    const registry = registryWith(cyclic)
    const outcome = await run(registry, {
      toolId: 'test.cyclic',
      version: '1.0.0',
      argumentsJson: '{}',
      allowedTools: ['test.cyclic']
    })
    expect(outcome).toMatchObject({ ok: false, code: 'TOOL_OUTPUT_INVALID' })
  })

  it('rejects non-canonicalizable outputs without throwing', async () => {
    const numeric = defineTool({
      id: 'test.numeric_output',
      ui: staticToolUI('other', '测试工具'),
      version: '1.0.0',
      description: 'numeric output',
      inputSchema: z.object({}),
      outputSchema: z.object({ n: z.number() }),
      sideEffect: 'none',
      approval: 'never',
      timeoutMs: 1000,
      maxOutputBytes: 1024,
      concurrency: 'safe',
      execute: async () => ({ n: Infinity })
    })
    const registry = registryWith(numeric)
    const outcome = await run(registry, {
      toolId: 'test.numeric_output',
      version: '1.0.0',
      argumentsJson: '{}',
      allowedTools: ['test.numeric_output']
    })
    expect(outcome).toMatchObject({ ok: false, code: 'TOOL_OUTPUT_INVALID' })
  })

  it('guards output hashing for values that admit non-finite numbers', async () => {
    const permissive = defineTool({
      id: 'test.permissive_output',
      ui: staticToolUI('other', '测试工具'),
      version: '1.0.0',
      description: 'permissive output',
      inputSchema: z.object({}),
      outputSchema: z.object({ n: z.unknown() }),
      sideEffect: 'none',
      approval: 'never',
      timeoutMs: 1000,
      maxOutputBytes: 1024,
      concurrency: 'safe',
      execute: async () => ({ n: Infinity })
    })
    const registry = registryWith(permissive)
    const outcome = await run(registry, {
      toolId: 'test.permissive_output',
      version: '1.0.0',
      argumentsJson: '{}',
      allowedTools: ['test.permissive_output']
    })
    expect(outcome).toMatchObject({ ok: false, code: 'TOOL_OUTPUT_INVALID' })
  })
})

describe('ToolContext snapshot', () => {
  it('passes the frozen run snapshot to the tool executor', async () => {
    const seen: unknown[] = []
    const snapshotTool = defineTool({
      id: 'test.snapshot',
      ui: staticToolUI('other', '测试工具'),
      version: '1.0.0',
      description: 'snapshot reader',
      inputSchema: z.object({}).strict(),
      outputSchema: z.object({ ok: z.boolean() }).strict(),
      sideEffect: 'read',
      approval: 'never',
      timeoutMs: 1000,
      maxOutputBytes: 1024,
      concurrency: 'safe',
      execute: async (_input, toolContext) => {
        seen.push(toolContext.snapshot)
        return { ok: true }
      }
    })
    const registry = createToolRegistry()
    registry.register(snapshotTool)
    const prepared = registry.prepare({
      toolId: 'test.snapshot',
      version: '1.0.0',
      argumentsJson: '{}',
      allowedTools: ['test.snapshot']
    })
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    const outcome = await registry.executePrepared(prepared.call, {
      ...context(),
      snapshot: { marker: 'frozen' }
    })
    expect(outcome).toMatchObject({ ok: true, output: { ok: true } })
    expect(seen).toEqual([{ marker: 'frozen' }])
  })
})
