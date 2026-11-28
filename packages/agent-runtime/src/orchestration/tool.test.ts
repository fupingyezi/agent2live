import { describe, expect, it } from 'vitest'
import { AGENT_CHILD_RESULT_PAYLOAD_LIMIT, hashCanonical } from '@agent2live/contracts'
import { AgentRuntimeError } from '../contracts'
import { createDispatchTool, createDispatchTracker, type ChildRunFactory, type ChildRunResult } from './tool'
import { createToolRegistry } from '../tools/registry'
import type { ToolHandle } from '../tools/definition'
import type { WorkflowDefinition } from './dispatch'

const workflow: WorkflowDefinition = {
  name: 'test.workflow',
  nodeQuotas: { agent: 2, validator: 1, tool: 1 },
  maxDepth: 2,
  maxNodes: 4,
  maxConcurrentReadOnly: 2
}

function context(signal = new AbortController().signal) {
  return {
    runId: 'arun_parent',
    callId: 'call_1',
    signal,
    clock: { now: () => 1000 },
    budget: { remainingContextTokens: 16_000 }
  }
}

async function dispatch(tool: ToolHandle, input: unknown, signal?: AbortSignal) {
  const registry = createToolRegistry()
  registry.register(tool)
  const prepared = registry.prepare({
    toolId: 'orchestration.dispatch',
    version: '1.0.0',
    argumentsJson: JSON.stringify(input),
    allowedTools: ['orchestration.dispatch']
  })
  if (!prepared.ok) throw Object.assign(new Error(prepared.code), { code: prepared.code })
  const outcome = await registry.executePrepared(prepared.call, context(signal))
  if (!outcome.ok) throw Object.assign(new Error(outcome.code), { code: outcome.code })
  return outcome.output as ChildRunResult
}

function factory(outputs: Array<{ status: 'completed' | 'failed'; output: unknown }>): ChildRunFactory {
  let index = 0
  return {
    async createChildRun() {
      return { runId: `arun_child_${index}`, created: true }
    },
    async awaitChildTerminal() {
      const next = outputs[Math.min(index, outputs.length - 1)]!
      index += 1
      return {
        status: next.status,
        output: next.output,
        resultSchema: 'test-child-result/1',
        errorCode: next.status === 'failed' ? 'E' : null,
        durationMs: 10
      }
    },
    async interruptChild() {}
  }
}

const dispatchInput = {
  nodeType: 'agent' as const,
  definitionId: 'analyst.layer',
  definitionVersion: '1.0.0',
  label: 'layer',
  task: '分析图层归属',
  context: {},
  writesCandidate: false
}

function toolOf(factoryImpl: ChildRunFactory) {
  return createDispatchTool({
    factory: factoryImpl,
    workflow,
    tracker: createDispatchTracker(workflow),
    parentRunId: 'arun_parent'
  })
}

describe('orchestration.dispatch', () => {
  it('creates a child and returns its child result', async () => {
    const tool = toolOf(factory([{ status: 'completed', output: { edges: [1, 2] } }]))
    const childResult = await dispatch(tool, dispatchInput)
    expect(childResult.childRunId).toBe('arun_child_0')
    expect(childResult.status).toBe('completed')
    expect(childResult.novelty).toBe('new')
    expect(childResult.resultSchema).toBe('test-child-result/1')
    expect(childResult.resultHash).toMatch(/^[0-9a-f]{64}$/)
  })

  it('rejects dispatch beyond quota', async () => {
    const tool = toolOf(
      factory([
        { status: 'completed', output: { a: 1 } },
        { status: 'completed', output: { a: 2 } },
        { status: 'completed', output: { a: 3 } }
      ])
    )
    await dispatch(tool, dispatchInput)
    await dispatch(tool, { ...dispatchInput, task: 'b', context: {} })
    await expect(dispatch(tool, { ...dispatchInput, task: 'c' })).rejects.toMatchObject({
      code: 'AGENT_DISPATCH_QUOTA_EXCEEDED'
    })
  })

  it('rejects further analysis after two consecutive duplicate child results', async () => {
    const analysisWorkflow: WorkflowDefinition = {
      ...workflow,
      nodeQuotas: { ...workflow.nodeQuotas, agent: 4 },
      maxNodes: 4
    }
    const tool = createDispatchTool({
      factory: factory([
        { status: 'completed', output: { same: true } },
        { status: 'completed', output: { same: true } },
        { status: 'completed', output: { same: true } }
      ]),
      workflow: analysisWorkflow,
      tracker: createDispatchTracker(analysisWorkflow),
      parentRunId: 'arun_parent'
    })
    const first = await dispatch(tool, dispatchInput)
    const second = await dispatch(tool, { ...dispatchInput, task: 'b' })
    const third = await dispatch(tool, { ...dispatchInput, task: 'c' })
    expect(first.novelty).toBe('new')
    expect(second.novelty).toBe('duplicate')
    expect(third.novelty).toBe('duplicate')
    await expect(dispatch(tool, { ...dispatchInput, task: 'd' })).rejects.toMatchObject({
      code: 'AGENT_DISPATCH_REDUNDANT'
    })
  })

  it('still allows the editor after duplicate child results', async () => {
    const tool = toolOf(
      factory([
        { status: 'completed', output: { same: true } },
        { status: 'completed', output: { same: true } },
        { status: 'completed', output: { edited: true } }
      ])
    )
    await dispatch(tool, dispatchInput)
    await dispatch(tool, { ...dispatchInput, task: 'b' })
    const editor = await dispatch(tool, {
      ...dispatchInput,
      nodeType: 'tool',
      definitionId: 'editor.layer',
      writesCandidate: true,
      task: 'edit'
    })
    expect(editor.status).toBe('completed')
  })

  it('passes failed child status through as a child result, not an exception', async () => {
    const tool = toolOf(factory([{ status: 'failed', output: null }]))
    const childResult = await dispatch(tool, dispatchInput)
    expect(childResult.status).toBe('failed')
    expect(childResult.errorCode).toBe('E')
    expect(childResult.novelty).toBe('not_applicable')
  })

  it('rejects dispatch beyond maxNodes even when per-type quota remains', async () => {
    const wideWorkflow: WorkflowDefinition = {
      name: 'test.wide',
      nodeQuotas: { agent: 10, validator: 10 },
      maxDepth: 2,
      maxNodes: 2,
      maxConcurrentReadOnly: 4
    }
    const tool = createDispatchTool({
      factory: factory([
        { status: 'completed', output: { a: 1 } },
        { status: 'completed', output: { a: 2 } }
      ]),
      workflow: wideWorkflow,
      tracker: createDispatchTracker(wideWorkflow),
      parentRunId: 'arun_parent'
    })
    await dispatch(tool, dispatchInput)
    await dispatch(tool, { ...dispatchInput, task: 'b' })
    await expect(dispatch(tool, { ...dispatchInput, task: 'c' })).rejects.toMatchObject({
      code: 'AGENT_DISPATCH_QUOTA_EXCEEDED'
    })
  })
})

describe('orchestration.dispatch host integration', () => {
  it('passes the tool call id to the factory and reports the result to onResult', async () => {
    const requests: Array<{ callId: string }> = []
    const reported: ChildRunResult[] = []
    const factoryImpl: ChildRunFactory = {
      async createChildRun(input) {
        requests.push({ callId: input.callId })
        return { runId: 'arun_child_1', created: true }
      },
      async awaitChildTerminal() {
        return {
          status: 'completed',
          output: { a: 1 },
          resultSchema: 'test-child-result/1',
          errorCode: null,
          durationMs: 5
        }
      },
      async interruptChild() {}
    }
    const tool = createDispatchTool({
      factory: factoryImpl,
      workflow,
      tracker: createDispatchTracker(workflow),
      parentRunId: 'arun_parent',
      onResult: async (result) => {
        reported.push(result)
      }
    })
    const result = await dispatch(tool, dispatchInput)
    expect(requests).toEqual([{ callId: 'call_1' }])
    expect(reported).toEqual([result])
    expect(reported[0]).toMatchObject({ childRunId: 'arun_child_1', novelty: 'new' })
  })

  it('short-circuits an already aborted dispatch without creating a child', async () => {
    let created = 0
    const factoryImpl: ChildRunFactory = {
      async createChildRun() {
        created += 1
        return { runId: 'arun_child_aborted', created: true }
      },
      async awaitChildTerminal() {
        throw new Error('unreachable')
      },
      async interruptChild() {}
    }
    const tool = toolOf(factoryImpl)
    const controller = new AbortController()
    controller.abort()
    await expect(dispatch(tool, dispatchInput, controller.signal)).rejects.toMatchObject({
      code: 'AGENT_RUN_CANCELLED'
    })
    expect(created).toBe(0)
  })

  it('skips the result sink when the child run was reused by idempotency', async () => {
    const reported: ChildRunResult[] = []
    const factoryImpl: ChildRunFactory = {
      async createChildRun() {
        return { runId: 'arun_child_existing', created: false }
      },
      async awaitChildTerminal() {
        return {
          status: 'completed',
          output: { a: 1 },
          resultSchema: 'test-child-result/1',
          errorCode: null,
          durationMs: 5
        }
      },
      async interruptChild() {}
    }
    const tool = createDispatchTool({
      factory: factoryImpl,
      workflow,
      tracker: createDispatchTracker(workflow),
      parentRunId: 'arun_parent',
      onResult: async (result) => {
        reported.push(result)
      }
    })
    const result = await dispatch(tool, dispatchInput)
    expect(result.childRunId).toBe('arun_child_existing')
    expect(reported).toEqual([])
  })

  it('normalizes an undefined child output to null', async () => {
    const tool = toolOf(factory([{ status: 'completed', output: undefined }]))
    const childResult = await dispatch(tool, dispatchInput)
    expect(childResult.output).toBeNull()
    expect(childResult.resultHash).toBeNull()
    expect(childResult.novelty).toBe('not_applicable')
  })

  it('replaces oversized child payloads with a measurable placeholder', async () => {
    const output = { blob: 'x'.repeat(AGENT_CHILD_RESULT_PAYLOAD_LIMIT + 1) }
    const tool = toolOf(factory([{ status: 'completed', output }]))
    const childResult = await dispatch(tool, dispatchInput)
    expect(childResult.output).toEqual({ truncated: true, bytes: expect.any(Number) })
    expect(childResult.resultHash).toBe(hashCanonical(childResult.output))
  })

  it('releases the active slot when the factory throws', async () => {
    let calls = 0
    const factoryImpl: ChildRunFactory = {
      async createChildRun() {
        calls += 1
        if (calls === 1) throw new AgentRuntimeError('AGENT_PROVIDER_REQUIRED')
        return { runId: 'arun_child_2', created: true }
      },
      async awaitChildTerminal() {
        return {
          status: 'completed',
          output: { ok: true },
          resultSchema: 'test-child-result/1',
          errorCode: null,
          durationMs: 1
        }
      },
      async interruptChild() {}
    }
    const narrowWorkflow: WorkflowDefinition = {
      ...workflow,
      nodeQuotas: { agent: 2 },
      maxConcurrentReadOnly: 1
    }
    const tool = createDispatchTool({
      factory: factoryImpl,
      workflow: narrowWorkflow,
      tracker: createDispatchTracker(narrowWorkflow),
      parentRunId: 'arun_parent'
    })
    await expect(dispatch(tool, dispatchInput)).rejects.toMatchObject({ code: 'AGENT_PROVIDER_REQUIRED' })
    const second = await dispatch(tool, { ...dispatchInput, task: 'b' })
    expect(second.status).toBe('completed')
  })

  it('rebuilds novelty from persisted child results', async () => {
    const tracker = createDispatchTracker(workflow, [
      { resultHash: hashCanonical({ same: true }), definitionId: 'analyst.layer' }
    ])
    const tool = createDispatchTool({
      factory: factory([{ status: 'completed', output: { same: true } }]),
      workflow,
      tracker,
      parentRunId: 'arun_parent'
    })
    const result = await dispatch(tool, dispatchInput)
    expect(result.novelty).toBe('duplicate')
  })
})
