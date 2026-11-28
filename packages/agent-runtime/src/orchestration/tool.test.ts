import { describe, expect, it } from 'vitest'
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

function context() {
  return {
    runId: 'arun_parent',
    callId: 'call_1',
    signal: new AbortController().signal,
    clock: { now: () => 1000 },
    budget: { remainingContextTokens: 16_000 }
  }
}

async function dispatch(tool: ToolHandle, input: unknown) {
  const registry = createToolRegistry()
  registry.register(tool)
  const prepared = registry.prepare({
    toolId: 'orchestration.dispatch',
    version: '1.0.0',
    argumentsJson: JSON.stringify(input),
    allowedTools: ['orchestration.dispatch']
  })
  if (!prepared.ok) throw Object.assign(new Error(prepared.code), { code: prepared.code })
  const outcome = await registry.executePrepared(prepared.call, context())
  if (!outcome.ok) throw Object.assign(new Error(outcome.code), { code: outcome.code })
  return outcome.output as ChildRunResult
}

function factory(outputs: Array<{ status: 'completed' | 'failed'; output: unknown }>): ChildRunFactory {
  let index = 0
  return {
    async createChildRun() {
      return { runId: `arun_child_${index}` }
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
