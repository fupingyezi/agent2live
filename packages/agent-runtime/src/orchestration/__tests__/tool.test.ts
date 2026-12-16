import { describe, expect, it } from 'vitest'
import { AGENT_CHILD_RESULT_PAYLOAD_LIMIT, hashCanonical } from '@agent2live/contracts'
import { z } from 'zod'
import { AgentRuntimeError, type ArtifactStore } from '../../contracts'
import type { ExternalAgentAdapter, ExternalAgentRegistry, ExternalRunSummary } from '../../external/adapter'
import { createDispatchTool, createDispatchTracker, type ChildRunFactory, type ChildRunResult } from '../tool'
import { createToolRegistry } from '../../tools/registry'
import type { ToolHandle } from '../../tools/definition'
import type { WorkflowDefinition } from '../dispatch'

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

  it('refunds quota when a dispatch fails before the child run exists', async () => {
    let calls = 0
    const tool = toolOf({
      async createChildRun() {
        calls += 1
        if (calls <= 2) throw new AgentRuntimeError('AGENT_DEFINITION_NOT_FOUND')
        return { runId: `arun_child_${calls}`, created: true }
      },
      async awaitChildTerminal() {
        return {
          status: 'completed' as const,
          output: { ok: true },
          resultSchema: 'test-child-result/1',
          errorCode: null,
          durationMs: 5
        }
      },
      async interruptChild() {}
    })

    await expect(dispatch(tool, { ...dispatchInput, task: 'fail-1' })).rejects.toMatchObject({
      code: 'AGENT_DEFINITION_NOT_FOUND'
    })
    await expect(dispatch(tool, { ...dispatchInput, task: 'fail-2' })).rejects.toMatchObject({
      code: 'AGENT_DEFINITION_NOT_FOUND'
    })
    // 配额只有 2：若失败派发也计入，这里第二次派发就会被拒绝。
    const first = await dispatch(tool, { ...dispatchInput, task: 'ok-1' })
    const second = await dispatch(tool, { ...dispatchInput, task: 'ok-2' })
    expect(first.status).toBe('completed')
    expect(second.status).toBe('completed')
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

  it('fails an oversized child payload when no artifact store is available', async () => {
    const output = { blob: 'x'.repeat(AGENT_CHILD_RESULT_PAYLOAD_LIMIT + 1) }
    const tool = toolOf(factory([{ status: 'completed', output }]))
    const childResult = await dispatch(tool, dispatchInput)
    expect(childResult).toMatchObject({
      status: 'failed',
      output: null,
      resultHash: null,
      errorCode: 'AGENT_RESULT_ARTIFACT_REQUIRED'
    })
  })

  it('stores an oversized child payload and grants the parent access', async () => {
    const output = { blob: 'x'.repeat(AGENT_CHILD_RESULT_PAYLOAD_LIMIT + 1) }
    const writes: Array<Parameters<ArtifactStore['put']>[0]> = []
    const artifacts: ArtifactStore = {
      async put(record) {
        writes.push(record)
        return { artifactId: 'a'.repeat(64), hash: 'a'.repeat(64) }
      },
      async get() {
        return null
      }
    }
    const activeWorkflow = workflow
    const tool = createDispatchTool({
      factory: factory([{ status: 'completed', output }]),
      workflow: activeWorkflow,
      tracker: createDispatchTracker(activeWorkflow),
      parentRunId: 'arun_parent',
      artifacts
    })

    const childResult = await dispatch(tool, dispatchInput)

    expect(childResult.output).toMatchObject({
      truncated: true,
      artifactId: 'a'.repeat(64)
    })
    expect(writes).toHaveLength(1)
    expect(writes[0]).toMatchObject({
      runId: 'arun_child_0',
      kind: 'child_result',
      grantRunIds: expect.arrayContaining(['arun_child_0', 'arun_parent'])
    })
  })

  it('fails closed when storing an oversized child payload fails', async () => {
    const output = { blob: 'x'.repeat(AGENT_CHILD_RESULT_PAYLOAD_LIMIT + 1) }
    const artifacts: ArtifactStore = {
      async put() {
        throw new Error('disk full')
      },
      async get() {
        return null
      }
    }
    const tool = createDispatchTool({
      factory: factory([{ status: 'completed', output }]),
      workflow,
      tracker: createDispatchTracker(workflow),
      parentRunId: 'arun_parent',
      artifacts
    })

    const childResult = await dispatch(tool, dispatchInput)

    expect(childResult).toMatchObject({
      status: 'failed',
      output: null,
      resultHash: null,
      errorCode: 'AGENT_RESULT_ARTIFACT_WRITE_FAILED'
    })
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

const externalWorkflow: WorkflowDefinition = {
  ...workflow,
  nodeQuotas: { ...workflow.nodeQuotas, external_agent: 2 }
}

const externalInput = {
  nodeType: 'external_agent' as const,
  externalAgentId: 'codex',
  definitionId: 'external.codex',
  definitionVersion: '1.0.0',
  label: 'codex',
  task: '外部分析',
  context: { repo: 'agent2live' },
  writesCandidate: false
}

function unusedFactory(): ChildRunFactory {
  return {
    async createChildRun() {
      throw new Error('external dispatch must not create a child run')
    },
    async awaitChildTerminal() {
      throw new Error('external dispatch must not await a child run')
    },
    async interruptChild() {
      throw new Error('external dispatch must not interrupt a child run')
    }
  }
}

function registryOf(
  adapter: ExternalAgentAdapter,
  options: { outputSchema?: z.ZodType<unknown>; resultSchema?: string } = {}
): ExternalAgentRegistry {
  return {
    get(id) {
      if (id !== adapter.id) return null
      return {
        adapter,
        outputSchema: options.outputSchema ?? z.object({ ok: z.boolean() }),
        resultSchema: options.resultSchema ?? 'test-external/1'
      }
    }
  }
}

function externalTool(options: {
  registry?: ExternalAgentRegistry
  workflow?: WorkflowDefinition
  depth?: number
  artifacts?: ArtifactStore
  emitSummary?: (summary: ExternalRunSummary) => Promise<void>
  onResult?: (result: ChildRunResult) => Promise<void>
}): ToolHandle {
  const activeWorkflow = options.workflow ?? externalWorkflow
  return createDispatchTool({
    factory: unusedFactory(),
    workflow: activeWorkflow,
    tracker: createDispatchTracker(activeWorkflow, [], options.depth ?? 0),
    parentRunId: 'arun_parent',
    ...(options.registry ? { externalAgents: options.registry } : {}),
    ...(options.artifacts ? { artifacts: options.artifacts } : {}),
    ...(options.emitSummary ? { emitSummary: options.emitSummary } : {}),
    ...(options.onResult ? { onResult: options.onResult } : {})
  })
}

function completedAdapter(
  output: unknown,
  options: { id?: string; costUsd?: number | null; durationMs?: number } = {}
): ExternalAgentAdapter {
  const id = options.id ?? 'codex'
  return {
    id,
    async start() {
      return { externalRunId: `xrun_${id}` }
    },
    async awaitTerminal() {
      return {
        status: 'completed',
        output,
        costUsd: options.costUsd ?? null,
        durationMs: options.durationMs ?? 10
      }
    },
    async interrupt() {
      throw new Error('a completed external run must not be interrupted')
    }
  }
}

describe('orchestration.dispatch external agents', () => {
  it('dispatches an external run and validates its output against the declared schema', async () => {
    const summaries: ExternalRunSummary[] = []
    const reported: ChildRunResult[] = []
    const starts: Array<{ task: string; context: Record<string, unknown> }> = []
    const adapter: ExternalAgentAdapter = {
      id: 'codex',
      async start(input) {
        starts.push({ task: input.task, context: input.context })
        return { externalRunId: 'xrun_completed' }
      },
      async awaitTerminal() {
        return { status: 'completed', output: { ok: true }, costUsd: 0.25, durationMs: 120 }
      },
      async interrupt() {
        throw new Error('a completed external run must not be interrupted')
      }
    }
    const tool = externalTool({
      registry: registryOf(adapter, { resultSchema: 'test-external/1' }),
      emitSummary: async (summary) => {
        summaries.push(summary)
      },
      onResult: async (result) => {
        reported.push(result)
      }
    })
    const result = await dispatch(tool, externalInput)
    expect(starts).toEqual([{ task: '外部分析', context: { repo: 'agent2live' } }])
    expect(result).toMatchObject({
      childRunId: 'xrun_completed',
      definitionId: 'external.codex',
      status: 'completed',
      output: { ok: true },
      resultSchema: 'test-external/1',
      errorCode: null,
      durationMs: 120,
      novelty: 'new'
    })
    expect(result.resultHash).toBe(hashCanonical({ ok: true }))
    expect(summaries).toEqual([
      {
        externalRunId: 'xrun_completed',
        status: 'completed',
        outputHash: hashCanonical({ ok: true }),
        costUsd: 0.25,
        durationMs: 120,
        audit: 'summary_only'
      }
    ])
    // 外部 run 没有 agent_runs 行：不落 child result，也不进入子结果回调。
    expect(reported).toEqual([])
  })

  it('passes a failed external terminal through as a child result', async () => {
    const summaries: ExternalRunSummary[] = []
    const adapter: ExternalAgentAdapter = {
      id: 'codex',
      async start() {
        return { externalRunId: 'xrun_failed' }
      },
      async awaitTerminal() {
        return { status: 'failed', output: { reason: 'crash' }, costUsd: 0.1, durationMs: 30 }
      },
      async interrupt() {}
    }
    const tool = externalTool({
      registry: registryOf(adapter),
      emitSummary: async (summary) => {
        summaries.push(summary)
      }
    })
    const result = await dispatch(tool, externalInput)
    expect(result).toMatchObject({
      childRunId: 'xrun_failed',
      status: 'failed',
      output: { reason: 'crash' },
      errorCode: null,
      durationMs: 30,
      novelty: 'not_applicable'
    })
    expect(result.resultHash).toBe(hashCanonical({ reason: 'crash' }))
    expect(summaries).toEqual([
      {
        externalRunId: 'xrun_failed',
        status: 'failed',
        outputHash: hashCanonical({ reason: 'crash' }),
        costUsd: 0.1,
        durationMs: 30,
        audit: 'summary_only'
      }
    ])
  })

  it('turns a schema mismatch into AGENT_OUTPUT_SCHEMA_INVALID', async () => {
    const summaries: ExternalRunSummary[] = []
    const tool = externalTool({
      registry: registryOf(completedAdapter({ ok: 'yes' }), {
        outputSchema: z.object({ ok: z.boolean() })
      }),
      emitSummary: async (summary) => {
        summaries.push(summary)
      }
    })
    const result = await dispatch(tool, externalInput)
    expect(result).toMatchObject({
      childRunId: 'xrun_codex',
      status: 'failed',
      output: null,
      resultSchema: 'test-external/1',
      resultHash: null,
      errorCode: 'AGENT_OUTPUT_SCHEMA_INVALID',
      novelty: 'not_applicable'
    })
    expect(summaries).toEqual([
      {
        externalRunId: 'xrun_codex',
        status: 'failed',
        outputHash: null,
        costUsd: null,
        durationMs: 10,
        audit: 'summary_only'
      }
    ])
  })

  it('rejects an unregistered external agent id', async () => {
    const tool = externalTool({ registry: registryOf(completedAdapter({ ok: true })) })
    await expect(dispatch(tool, { ...externalInput, externalAgentId: 'missing' })).rejects.toMatchObject({
      code: 'AGENT_EXTERNAL_UNAVAILABLE'
    })
  })

  it('maps a failed start to a failed child result without a summary', async () => {
    const summaries: ExternalRunSummary[] = []
    const adapter: ExternalAgentAdapter = {
      id: 'codex',
      async start() {
        throw new Error('spawn failed')
      },
      async awaitTerminal() {
        throw new Error('unreachable')
      },
      async interrupt() {
        throw new Error('unreachable')
      }
    }
    const tool = externalTool({
      registry: registryOf(adapter),
      emitSummary: async (summary) => {
        summaries.push(summary)
      }
    })
    const result = await dispatch(tool, externalInput)
    expect(result).toMatchObject({
      childRunId: 'external-unavailable:call_1',
      status: 'failed',
      output: null,
      resultHash: null,
      errorCode: 'AGENT_EXTERNAL_UNAVAILABLE',
      novelty: 'not_applicable'
    })
    expect(summaries).toEqual([])
  })

  it('maps a failed await to a failed child result with the adapter error code', async () => {
    const summaries: ExternalRunSummary[] = []
    const adapter: ExternalAgentAdapter = {
      id: 'codex',
      async start() {
        return { externalRunId: 'xrun_await' }
      },
      async awaitTerminal() {
        throw new AgentRuntimeError('AGENT_EXTERNAL_TIMEOUT')
      },
      async interrupt() {}
    }
    const tool = externalTool({
      registry: registryOf(adapter),
      emitSummary: async (summary) => {
        summaries.push(summary)
      }
    })
    const result = await dispatch(tool, externalInput)
    expect(result).toMatchObject({
      childRunId: 'xrun_await',
      status: 'failed',
      output: null,
      resultHash: null,
      errorCode: 'AGENT_EXTERNAL_TIMEOUT',
      novelty: 'not_applicable'
    })
    expect(summaries).toEqual([
      {
        externalRunId: 'xrun_await',
        status: 'failed',
        outputHash: null,
        costUsd: null,
        durationMs: 0,
        audit: 'summary_only'
      }
    ])
  })

  it('interrupts the external run and returns cancelled when the dispatch is aborted', async () => {
    const summaries: ExternalRunSummary[] = []
    const interrupted: string[] = []
    let started: () => void = () => undefined
    const startedSignal = new Promise<void>((resolve) => {
      started = resolve
    })
    let waits = 0
    const adapter: ExternalAgentAdapter = {
      id: 'codex',
      async start() {
        started()
        return { externalRunId: 'xrun_abort' }
      },
      async awaitTerminal() {
        waits += 1
        // 第一次永不收敛：只能由派发侧的中止结束等待；重试立即完成。
        if (waits === 1) return new Promise(() => undefined)
        return { status: 'completed', output: { ok: true }, costUsd: null, durationMs: 1 }
      },
      async interrupt(externalRunId) {
        interrupted.push(externalRunId)
      }
    }
    const narrowWorkflow: WorkflowDefinition = {
      ...externalWorkflow,
      maxConcurrentReadOnly: 1
    }
    const tool = externalTool({
      registry: registryOf(adapter),
      workflow: narrowWorkflow,
      emitSummary: async (summary) => {
        summaries.push(summary)
      }
    })
    const controller = new AbortController()
    const pending = dispatch(tool, externalInput, controller.signal)
    await startedSignal
    controller.abort()
    const result = await pending
    expect(result).toMatchObject({
      childRunId: 'xrun_abort',
      status: 'cancelled',
      output: null,
      resultHash: null,
      errorCode: null,
      novelty: 'not_applicable'
    })
    expect(interrupted).toEqual(['xrun_abort'])
    expect(summaries).toEqual([
      {
        externalRunId: 'xrun_abort',
        status: 'cancelled',
        outputHash: null,
        costUsd: null,
        durationMs: 0,
        audit: 'summary_only'
      }
    ])
    // 取消路径也必须释放并发槽位：同一工具在只读并发上限 1 下还能继续派发。
    const second = await dispatch(tool, externalInput)
    expect(second.status).toBe('completed')
  })

  it('enforces the external agent quota from the workflow', async () => {
    const limited: WorkflowDefinition = {
      ...externalWorkflow,
      nodeQuotas: { ...externalWorkflow.nodeQuotas, external_agent: 1 }
    }
    const tool = externalTool({ registry: registryOf(completedAdapter({ ok: true })), workflow: limited })
    await dispatch(tool, externalInput)
    await expect(dispatch(tool, externalInput)).rejects.toMatchObject({
      code: 'AGENT_DISPATCH_QUOTA_EXCEEDED'
    })
  })

  it('enforces the workflow depth for external nodes', async () => {
    const tool = externalTool({
      registry: registryOf(completedAdapter({ ok: true })),
      depth: externalWorkflow.maxDepth
    })
    await expect(dispatch(tool, externalInput)).rejects.toMatchObject({
      code: 'AGENT_DISPATCH_DEPTH_EXCEEDED'
    })
  })

  it('requires externalAgentId for external nodes and forbids it elsewhere', () => {
    const tool = externalTool({ registry: registryOf(completedAdapter({ ok: true })) })
    const registry = createToolRegistry()
    registry.register(tool)
    const prepare = (input: unknown) =>
      registry.prepare({
        toolId: 'orchestration.dispatch',
        version: '1.0.0',
        argumentsJson: JSON.stringify(input),
        allowedTools: ['orchestration.dispatch']
      })
    expect(prepare({ ...externalInput, externalAgentId: undefined })).toMatchObject({
      ok: false,
      code: 'TOOL_INPUT_INVALID'
    })
    expect(prepare({ ...dispatchInput, externalAgentId: 'codex' })).toMatchObject({
      ok: false,
      code: 'TOOL_INPUT_INVALID'
    })
  })

  it('passes cancelled and unknown_outcome terminals through as child results', async () => {
    for (const status of ['cancelled', 'unknown_outcome'] as const) {
      const summaries: ExternalRunSummary[] = []
      let interrupts = 0
      const adapter: ExternalAgentAdapter = {
        id: 'codex',
        async start() {
          return { externalRunId: `xrun_${status}` }
        },
        async awaitTerminal() {
          return { status, output: null, costUsd: 0.5, durationMs: 7 }
        },
        async interrupt() {
          interrupts += 1
        }
      }
      const tool = externalTool({
        registry: registryOf(adapter),
        emitSummary: async (summary) => {
          summaries.push(summary)
        }
      })
      const result = await dispatch(tool, externalInput)
      expect(result).toMatchObject({
        childRunId: `xrun_${status}`,
        status,
        output: null,
        resultHash: null,
        errorCode: null,
        durationMs: 7,
        novelty: 'not_applicable'
      })
      expect(summaries).toEqual([
        {
          externalRunId: `xrun_${status}`,
          status,
          outputHash: null,
          costUsd: 0.5,
          durationMs: 7,
          audit: 'summary_only'
        }
      ])
      expect(interrupts).toBe(0)
    }
  })

  it('fails an oversized external payload when no artifact store is available', async () => {
    const summaries: ExternalRunSummary[] = []
    const output = { blob: 'x'.repeat(AGENT_CHILD_RESULT_PAYLOAD_LIMIT + 1) }
    const tool = externalTool({
      registry: registryOf(completedAdapter(output), { outputSchema: z.object({ blob: z.string() }) }),
      emitSummary: async (summary) => {
        summaries.push(summary)
      }
    })
    const result = await dispatch(tool, externalInput)
    expect(result).toMatchObject({
      status: 'failed',
      output: null,
      resultHash: null,
      errorCode: 'AGENT_RESULT_ARTIFACT_REQUIRED'
    })
    expect(summaries).toHaveLength(1)
    expect(summaries[0]?.status).toBe('failed')
    expect(summaries[0]?.outputHash).toBeNull()
  })

  it('stores an oversized external payload for the parent run', async () => {
    const summaries: ExternalRunSummary[] = []
    const writes: Array<Parameters<ArtifactStore['put']>[0]> = []
    const output = { blob: 'x'.repeat(AGENT_CHILD_RESULT_PAYLOAD_LIMIT + 1) }
    const artifacts: ArtifactStore = {
      async put(record) {
        writes.push(record)
        return { artifactId: 'b'.repeat(64), hash: 'b'.repeat(64) }
      },
      async get() {
        return null
      }
    }
    const tool = externalTool({
      registry: registryOf(completedAdapter(output), { outputSchema: z.object({ blob: z.string() }) }),
      artifacts,
      emitSummary: async (summary) => {
        summaries.push(summary)
      }
    })
    const result = await dispatch(tool, externalInput)
    expect(result).toMatchObject({
      status: 'completed',
      output: {
        truncated: true,
        artifactId: 'b'.repeat(64),
        hash: 'b'.repeat(64)
      }
    })
    expect(writes).toHaveLength(1)
    expect(writes[0]).toMatchObject({
      runId: 'arun_parent',
      kind: 'child_result',
      grantRunIds: ['arun_parent']
    })
    expect(summaries[0]?.outputHash).toBe(result.resultHash)
  })

  it('rejects external run ids outside the dispatch contract before waiting', async () => {
    for (const externalRunId of ['', 'a'.repeat(65), 'a'.repeat(128)]) {
      const summaries: ExternalRunSummary[] = []
      let waits = 0
      const adapter: ExternalAgentAdapter = {
        id: 'codex',
        async start() {
          return { externalRunId }
        },
        async awaitTerminal() {
          waits += 1
          return { status: 'completed', output: { ok: true }, costUsd: null, durationMs: 1 }
        },
        async interrupt() {}
      }
      const tool = externalTool({
        registry: registryOf(adapter),
        emitSummary: async (summary) => {
          summaries.push(summary)
        }
      })
      const result = await dispatch(tool, externalInput)
      expect(result).toMatchObject({
        childRunId: 'external-unavailable:call_1',
        status: 'failed',
        output: null,
        resultHash: null,
        errorCode: 'AGENT_EXTERNAL_UNAVAILABLE',
        novelty: 'not_applicable'
      })
      expect(waits).toBe(0)
      expect(summaries).toEqual([])
    }
    const validRunId = 'b'.repeat(64)
    const summaries: ExternalRunSummary[] = []
    const validResult = await dispatch(
      externalTool({
        registry: registryOf({
          id: 'codex',
          async start() {
            return { externalRunId: validRunId }
          },
          async awaitTerminal() {
            return { status: 'completed', output: { ok: true }, costUsd: null, durationMs: 1 }
          },
          async interrupt() {}
        }),
        emitSummary: async (summary) => {
          summaries.push(summary)
        }
      }),
      externalInput
    )
    expect(validResult).toMatchObject({ childRunId: validRunId, status: 'completed' })
    expect(summaries).toHaveLength(1)
    expect(summaries[0]?.externalRunId).toBe(validRunId)
  })

  it('settles non-serializable external outputs as failed results and still emits the summary', async () => {
    const cyclic: Record<string, unknown> = {}
    cyclic.self = cyclic
    for (const output of [cyclic, 1n, () => undefined]) {
      const summaries: ExternalRunSummary[] = []
      const tool = externalTool({
        registry: registryOf(completedAdapter(output, { costUsd: 0.4, durationMs: 25 }), {
          outputSchema: z.unknown()
        }),
        emitSummary: async (summary) => {
          summaries.push(summary)
        }
      })
      const result = await dispatch(tool, externalInput)
      expect(result).toMatchObject({
        status: 'failed',
        output: null,
        resultHash: null,
        errorCode: 'AGENT_OUTPUT_SCHEMA_INVALID',
        novelty: 'not_applicable',
        durationMs: 25
      })
      // 载荷不可序列化只影响子结果，外部成本与耗时仍必须进入摘要。
      expect(summaries).toEqual([
        {
          externalRunId: 'xrun_codex',
          status: 'failed',
          outputHash: null,
          costUsd: 0.4,
          durationMs: 25,
          audit: 'summary_only'
        }
      ])
    }
  })

  it('interrupts a late external run id discovered after the dispatch was aborted', async () => {
    const summaries: ExternalRunSummary[] = []
    const interrupted: string[] = []
    let started: () => void = () => undefined
    const startedSignal = new Promise<void>((resolve) => {
      started = resolve
    })
    let releaseStart: (value: { externalRunId: string }) => void = () => undefined
    const adapter: ExternalAgentAdapter = {
      id: 'codex',
      start() {
        started()
        return new Promise((resolve) => {
          releaseStart = resolve
        })
      },
      async awaitTerminal() {
        throw new Error('an aborted dispatch must not wait for the external run')
      },
      async interrupt(externalRunId) {
        interrupted.push(externalRunId)
      }
    }
    const tool = externalTool({
      registry: registryOf(adapter),
      emitSummary: async (summary) => {
        summaries.push(summary)
      }
    })
    const controller = new AbortController()
    const pending = dispatch(tool, externalInput, controller.signal)
    await startedSignal
    controller.abort()
    releaseStart({ externalRunId: 'xrun_late' })
    const result = await pending
    expect(result).toMatchObject({
      childRunId: 'xrun_late',
      status: 'cancelled',
      output: null,
      errorCode: null
    })
    expect(interrupted).toEqual(['xrun_late'])
    expect(summaries).toEqual([
      {
        externalRunId: 'xrun_late',
        status: 'cancelled',
        outputHash: null,
        costUsd: null,
        durationMs: 0,
        audit: 'summary_only'
      }
    ])
  })

  it('keeps the cancelled result when interrupt throws synchronously', async () => {
    let started: () => void = () => undefined
    const startedSignal = new Promise<void>((resolve) => {
      started = resolve
    })
    const adapter: ExternalAgentAdapter = {
      id: 'codex',
      async start() {
        started()
        return { externalRunId: 'xrun_sync_interrupt' }
      },
      async awaitTerminal() {
        return new Promise(() => undefined)
      },
      interrupt() {
        throw new Error('interrupt failed')
      }
    }
    const tool = externalTool({ registry: registryOf(adapter), emitSummary: async () => undefined })
    const controller = new AbortController()
    const pending = dispatch(tool, externalInput, controller.signal)
    await startedSignal
    controller.abort()
    const result = await pending
    expect(result).toMatchObject({ status: 'cancelled', childRunId: 'xrun_sync_interrupt' })
  })
})

describe('dispatch history evidence seeding', () => {
  it('counts prior root evidence without consuming current-run dispatch quota', () => {
    const tracker = createDispatchTracker(workflow, [
      { resultHash: hashCanonical('prior'), definitionId: 'analyst.layer', evidenceOnly: true }
    ])
    expect(tracker.state().completedByDefinition).toEqual({ 'analyst.layer': 1 })
    expect(tracker.state().dispatchedByDefinition).toEqual({})
    expect(tracker.state().activeByDefinition).toEqual({})
  })
})
