import { staticToolUI } from '../../operations/presentation'
import { describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { hashCanonical } from '@agent2live/contracts'
import { AgentRuntimeError } from '../../agent/errors'
import { defineTool, type ToolGuard, type ToolHook, type ToolSpecification } from '../definition'
import { createToolRegistry } from '../registry'
import type { ToolErrorNormalizer } from '../errors'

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

function toolOf(
  id: string,
  execute: () => Promise<{ value: number }>,
  overrides: Partial<ToolSpecification<{ value: number }, { value: number }>> = {}
) {
  return defineTool({
    id,
    ui: staticToolUI('other', `工具 · ${id}`),
    version: '1.0.0',
    description: id,
    inputSchema: z.object({}),
    outputSchema: z.object({ value: z.number() }),
    sideEffect: 'none',
    approval: 'never',
    timeoutMs: 1000,
    maxOutputBytes: 1024,
    concurrency: 'safe',
    ...overrides,
    execute: execute
  })
}

async function run(
  handle: ReturnType<typeof toolOf>,
  options: {
    hooks?: readonly ToolHook[]
    guards?: readonly ToolGuard[]
    normalizeError?: ToolErrorNormalizer
  } = {}
) {
  const registry = createToolRegistry(options.hooks ?? [], {
    ...(options.guards === undefined ? {} : { toolGuards: options.guards }),
    ...(options.normalizeError === undefined ? {} : { normalizeError: options.normalizeError })
  })
  registry.register(handle)
  const prepared = registry.prepare({
    toolId: handle.id,
    version: '1.0.0',
    argumentsJson: '{}',
    allowedTools: [handle.id]
  })
  if (!prepared.ok) throw new Error('prepare failed')
  return registry.executePrepared(prepared.call, context())
}

describe('tool execution pipeline errors', () => {
  it('keeps structured diagnostics audit-only and exposes a safe model detail', async () => {
    const tool = toolOf('test.diagnostics', async () => {
      throw new AgentRuntimeError('SANDBOX_SCRIPT_FAILED', {
        detail: 'exit:3',
        exitCode: 3,
        stderrPreview: 'boom',
        secret: 'raw-secret'
      })
    })
    const outcome = await run(tool)
    expect(outcome).toMatchObject({
      ok: false,
      code: 'SANDBOX_SCRIPT_FAILED',
      detail: expect.stringContaining('exit:3'),
      diagnostics: { exitCode: 3, secret: 'raw-secret' }
    })
    if (!outcome.ok) {
      expect(outcome.detail).toContain('boom')
      expect(outcome.detail).not.toContain('raw-secret')
    }
  })

  it('normalizes host errors through the injected normalizer', async () => {
    class HostError extends Error {
      constructor(
        readonly code: string,
        readonly details: Record<string, unknown>
      ) {
        super(code)
      }
    }
    const tool = toolOf('test.host_error', async () => {
      throw new HostError('REQUEST_INVALID', { reason: 'bad layer' })
    })
    const normalizeError: ToolErrorNormalizer = (error) =>
      error instanceof HostError ? new AgentRuntimeError(error.code, error.details) : null
    const outcome = await run(tool, { normalizeError })
    expect(outcome).toMatchObject({
      ok: false,
      code: 'REQUEST_INVALID',
      detail: 'bad layer',
      diagnostics: { reason: 'bad layer' }
    })
  })

  it('maps unknown errors to TOOL_EXECUTION_BLOCKED without leaking messages', async () => {
    const tool = toolOf('test.unknown_error', async () => {
      throw new Error('secret stack')
    })
    const outcome = await run(tool)
    expect(outcome).toMatchObject({ ok: false, code: 'TOOL_EXECUTION_BLOCKED' })
    expect(outcome.ok).toBe(false)
    if (!outcome.ok) expect(outcome.detail).toBeUndefined()
  })
})

describe('tool execution pipeline pre-hooks and guards', () => {
  it('blocks execution from preExecute hooks with structured errors', async () => {
    const execute = vi.fn(async () => ({ value: 1 }))
    const tool = toolOf('test.pre_block', execute)
    const outcome = await run(tool, {
      hooks: [
        {
          async preExecute() {
            return { block: new AgentRuntimeError('PRE_BLOCKED', { reason: 'policy' }) }
          }
        }
      ]
    })
    expect(outcome).toMatchObject({ ok: false, code: 'PRE_BLOCKED', detail: 'policy' })
    expect(execute).not.toHaveBeenCalled()
  })

  it('keeps a guard denial monotonic and still collects post contexts', async () => {
    const execute = vi.fn(async () => ({ value: 1 }))
    const tool = toolOf('test.guard', execute)
    const outcome = await run(tool, {
      guards: [
        {
          async guard() {
            return new AgentRuntimeError('GUARD_DENIED')
          }
        }
      ],
      hooks: [
        {
          async postExecute() {
            return { replaceOutput: { value: 99 }, additionalContexts: ['run verification'] }
          }
        }
      ]
    })
    expect(outcome).toMatchObject({
      ok: false,
      code: 'GUARD_DENIED',
      additionalContexts: ['run verification']
    })
    expect(execute).not.toHaveBeenCalled()
  })
})

describe('tool execution pipeline post-hooks', () => {
  it('lets postExecute observe failures and append bounded contexts', async () => {
    const tool = toolOf('test.post_failure', async () => {
      throw new AgentRuntimeError('FAILED', { detail: 'exit:1' })
    })
    const observed: string[] = []
    const outcome = await run(tool, {
      hooks: [
        {
          async postExecute(call) {
            observed.push(call.outcome.ok ? 'ok' : call.outcome.code)
            return { additionalContexts: ['inspect the failing input', 'inspect the failing input'] }
          }
        }
      ]
    })
    expect(observed).toEqual(['FAILED'])
    expect(outcome).toMatchObject({
      ok: false,
      code: 'FAILED',
      additionalContexts: ['inspect the failing input']
    })
  })

  it('replaces successful output and recomputes its hash before result observers', async () => {
    const tool = toolOf('test.replace', async () => ({ value: 1 }))
    const result = vi.fn(async () => undefined)
    const outcome = await run(tool, {
      hooks: [
        {
          async postExecute() {
            return { replaceOutput: { value: 2 } }
          },
          result
        }
      ]
    })
    expect(outcome).toMatchObject({
      ok: true,
      output: { value: 2 },
      outputHash: hashCanonical({ value: 2 })
    })
    expect(result).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: { ok: true, output: { value: 2 } } }),
      expect.objectContaining({ runId: 'arun_1' })
    )
  })

  it('normalizes hook exceptions without collapsing them to an empty code', async () => {
    const tool = toolOf('test.hook_throws', async () => ({ value: 1 }))
    const outcome = await run(tool, {
      hooks: [
        {
          async preExecute() {
            throw new AgentRuntimeError('HOOK_DENIED', { detail: 'blocked by hook' })
          }
        }
      ]
    })
    expect(outcome).toMatchObject({
      ok: false,
      code: 'HOOK_DENIED',
      detail: 'blocked by hook'
    })
  })
})

describe('tool projection and finalization', () => {
  it('projects tool-owned content and enforces finalizeContent', async () => {
    const projected = toolOf('test.projected', async () => ({ value: 1 }), {
      projectContent: (output) => ({ value: output.value * 10 })
    })
    const success = await run(projected)
    expect(success).toMatchObject({ ok: true, output: { value: 10 } })

    const rejected = toolOf('test.finalize_reject', async () => ({ value: 1 }), {
      finalizeContent: () => {
        throw new AgentRuntimeError('FINALIZE_FAILED', { detail: 'invariant broken' })
      }
    })
    const failure = await run(rejected)
    expect(failure).toMatchObject({ ok: false, code: 'FINALIZE_FAILED', detail: 'invariant broken' })
  })
})
