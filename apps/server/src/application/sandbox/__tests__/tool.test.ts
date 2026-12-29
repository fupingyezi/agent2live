import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { createDefaultPolicyEngine, type AgentDefinition, type ToolHandle } from '@agent2live/agent-runtime'
// 仅测试使用真实 Registry 验证准备和执行行为，生产代码不依赖内部注册器。
import { createToolRegistry } from '../../../../../../packages/agent-runtime/src/tools/registry'
import type { SandboxBackend, SandboxRunInput } from '../backend'
import { createSandboxTools, SANDBOX_APPEND_SCRIPT_TOOL_ID, SANDBOX_EXECUTE_TOOL_ID } from '../tool'

/** 单入口场景只注册工具集合里的执行工具，保持原有的权限与审批范围。 */
function executeTool(backend: SandboxBackend): ToolHandle {
  const tool = createSandboxTools(backend).find((candidate) => candidate.id === SANDBOX_EXECUTE_TOOL_ID)
  if (tool === undefined) throw new Error('sandbox execute tool is missing')
  return tool
}

function context() {
  return {
    runId: 'arun_1',
    callId: 'call_1',
    signal: new AbortController().signal,
    clock: { now: () => 1000 },
    budget: { remainingContextTokens: 16_000 },
    snapshot: null
  }
}

async function runTool(tool: ToolHandle, input: unknown, toolId = tool.id) {
  const registry = createToolRegistry()
  registry.register(tool)
  const prepared = registry.prepare({
    toolId,
    version: '1.0.0',
    argumentsJson: JSON.stringify(input),
    allowedTools: [toolId]
  })
  if (!prepared.ok) return prepared
  registry.resolve(toolId)?.approvalPreview?.(prepared.call.parsedInput, context().runId)
  return registry.executePrepared(prepared.call, context())
}

const okBackend: SandboxBackend = {
  async availability() {
    return { available: true, backend: 'macos-sandbox-exec', profileVersion: 'node22-typescript/1' }
  },
  async run(input: SandboxRunInput) {
    expect(input.runId).toBe('arun_1')
    expect(input.toolCallId).toBe('call_1')
    return {
      ok: true,
      manifest: {
        schemaVersion: 'sandbox-manifest/1',
        outputs: [
          {
            name: 'layer.png',
            mediaType: 'image/png',
            sha256: 'a'.repeat(64),
            bytes: 1024,
            assetId: 'ast_layer'
          }
        ],
        notes: []
      },
      durationMs: 5,
      exitCode: 0
    }
  }
}

const definition: AgentDefinition = {
  id: 'agent.sandbox-test',
  version: '1.0.0',
  kind: 'single',
  systemPrompt: '',
  allowedTools: [SANDBOX_APPEND_SCRIPT_TOOL_ID, SANDBOX_EXECUTE_TOOL_ID],
  outputSchema: z.object({}),
  proposalSchema: 'sandbox-proposal/1',
  ambiguityHandling: 'fail_with_questions',
  projection: null,
  limits: {}
}

describe('sandbox.execute_script', () => {
  it('passes script and inputs to the backend and returns the manifest', async () => {
    const outcome = await runTool(executeTool(okBackend), {
      script: { language: 'typescript', source: 'export async function main() {}' },
      inputs: []
    })
    expect(outcome.ok).toBe(true)
    if (outcome.ok) {
      expect(outcome.output).toMatchObject({
        schemaVersion: 'sandbox-manifest/1',
        outputs: [{ name: 'layer.png', assetId: 'ast_layer' }]
      })
    }
  })

  it('executes script chunks appended in multiple tool calls', async () => {
    let source = ''
    const tools = createSandboxTools({
      async availability() {
        return { available: true, backend: 'macos-sandbox-exec', profileVersion: 'node22-typescript/1' }
      },
      async run(input) {
        source = input.script.source
        return {
          ok: true,
          manifest: { schemaVersion: 'sandbox-manifest/1', outputs: [], notes: [] },
          durationMs: 5,
          exitCode: 0
        }
      }
    })
    const append = tools.find((tool) => tool.id === SANDBOX_APPEND_SCRIPT_TOOL_ID)!
    const execute = tools.find((tool) => tool.id === SANDBOX_EXECUTE_TOOL_ID)!

    expect(await runTool(append, { language: 'typescript', source: 'const x = 1;\n' })).toMatchObject({
      ok: true
    })
    expect(
      await runTool(append, { language: 'typescript', source: 'export async function main() {}\n' })
    ).toMatchObject({ ok: true })
    expect(await runTool(execute, { inputs: [] })).toMatchObject({ ok: true })
    expect(source).toBe('const x = 1;\nexport async function main() {}\n')
  })

  it('clears the accumulated draft after execution', async () => {
    let runs = 0
    const tools = createSandboxTools({
      async availability() {
        return { available: true, backend: 'macos-sandbox-exec', profileVersion: 'node22-typescript/1' }
      },
      async run() {
        runs += 1
        return {
          ok: true,
          manifest: { schemaVersion: 'sandbox-manifest/1', outputs: [], notes: [] },
          durationMs: 5,
          exitCode: 0
        }
      }
    })
    const append = tools.find((tool) => tool.id === SANDBOX_APPEND_SCRIPT_TOOL_ID)!
    const execute = tools.find((tool) => tool.id === SANDBOX_EXECUTE_TOOL_ID)!

    await runTool(append, { language: 'javascript', source: 'void 0' })
    expect(await runTool(execute, { inputs: [] })).toMatchObject({ ok: true })
    expect(await runTool(execute, { inputs: [] })).toMatchObject({
      ok: false,
      code: 'TOOL_INPUT_INVALID'
    })
    expect(runs).toBe(1)
  })
})

describe('sandbox draft limits and failure handling', () => {
  it('rejects changing language inside one script draft', async () => {
    const tools = createSandboxTools(okBackend)
    const append = tools.find((tool) => tool.id === SANDBOX_APPEND_SCRIPT_TOOL_ID)!

    await runTool(append, { language: 'typescript', source: 'void 0' })
    expect(await runTool(append, { language: 'javascript', source: 'void 0' })).toMatchObject({
      ok: false,
      code: 'TOOL_INPUT_INVALID'
    })
  })

  it('rejects a script draft beyond the hard character cap', async () => {
    const tools = createSandboxTools(okBackend)
    const append = tools.find((tool) => tool.id === SANDBOX_APPEND_SCRIPT_TOOL_ID)!

    for (let index = 0; index < 13; index += 1) {
      expect(await runTool(append, { language: 'javascript', source: 'a'.repeat(15_000) })).toMatchObject({
        ok: true
      })
    }
    expect(await runTool(append, { language: 'javascript', source: 'b'.repeat(5_001) })).toMatchObject({
      ok: false,
      code: 'TOOL_INPUT_INVALID'
    })
  })

  it('fails closed when the sandbox is unavailable', async () => {
    const outcome = await runTool(
      executeTool({
        async availability() {
          return {
            available: false,
            backend: 'unavailable',
            profileVersion: 'node22-typescript/1',
            reason: 'probe failed'
          }
        },
        async run() {
          throw new Error('must not run')
        }
      }),
      { script: { language: 'javascript', source: 'void 0' }, inputs: [] }
    )
    expect(outcome).toMatchObject({ ok: false, code: 'SANDBOX_UNAVAILABLE' })
  })

  it('maps backend failures to their stable codes', async () => {
    const outcome = await runTool(
      executeTool({
        async availability() {
          return { available: true, backend: 'macos-sandbox-exec', profileVersion: 'node22-typescript/1' }
        },
        async run() {
          return {
            ok: false,
            code: 'SANDBOX_TIMEOUT',
            durationMs: 120_000,
            exitCode: null,
            signal: 'SIGKILL'
          }
        }
      }),
      { script: { language: 'javascript', source: 'void 0' }, inputs: [] }
    )
    expect(outcome).toMatchObject({ ok: false, code: 'SANDBOX_TIMEOUT' })
  })

  it('rejects input names with path separators at prepare time', async () => {
    const outcome = await runTool(executeTool(okBackend), {
      script: { language: 'javascript', source: 'void 0' },
      inputs: [{ assetId: 'ast_1', name: '../x' }]
    })
    expect(outcome).toMatchObject({ ok: false, code: 'TOOL_INPUT_INVALID' })
  })
})

describe('sandbox script approvals', () => {
  it('requires explicit approval for each proposal', () => {
    const registry = createToolRegistry()
    registry.register(executeTool(okBackend))
    const spec = registry.resolve('sandbox.execute_script')
    expect(spec).toMatchObject({
      id: 'sandbox.execute_script',
      version: '1.0.0',
      sideEffect: 'proposal',
      approval: 'always'
    })
    expect(spec?.scope).toBeUndefined()
  })

  it('requires approval even without an explicit scope', () => {
    const registry = createToolRegistry()
    registry.register(executeTool(okBackend))
    const spec = registry.resolve('sandbox.execute_script')!
    const decision = createDefaultPolicyEngine().decide({
      run: { id: 'arun_1', scope: { kind: 'artProject', id: 'ap_1' }, baseHashes: {} },
      tool: {
        id: spec.id,
        sideEffect: spec.sideEffect,
        approval: spec.approval
      },
      binding: null,
      definition
    })
    expect(decision).toEqual({ outcome: 'require_approval', rule: 'APPROVAL_ALWAYS' })
  })

  it('previews the exact script and authorized input names, with isolated drafts and no stale execution', async () => {
    const [append, execute] = createSandboxTools(okBackend)
    const registry = createToolRegistry()
    registry.register(execute!)
    await runTool(append!, { language: 'typescript', source: 'const width = ' })
    await runTool(append!, { language: 'typescript', source: '300' })
    const inputs = [{ rootId: '318ff7eb-d4a1-426f-aeb2-13076331c954', path: '尺寸表.csv', name: 'sizes.csv' }]
    const prepare = () => {
      const prepared = registry.prepare({
        toolId: execute!.id,
        version: '1.0.0',
        argumentsJson: JSON.stringify({ inputs }),
        allowedTools: [execute!.id]
      })
      if (!prepared.ok) throw new Error(prepared.code)
      return prepared.call
    }
    const preview = registry.resolve(execute!.id)!.approvalPreview!
    const call = prepare()
    const text = preview(call.parsedInput, context().runId)
    expect(text).toContain('const width = 300')
    expect(text).toContain('尺寸表.csv')
    expect(text).toContain('sizes.csv')
    expect(preview(prepare().parsedInput, 'arun_other')).not.toContain('const width')
    await runTool(append!, { language: 'typescript', source: '0' })
    expect(await registry.executePrepared(call, context())).toMatchObject({
      ok: false,
      code: 'TOOL_INPUT_INVALID'
    })
  })

  it('does not launch a script without a matching preview', async () => {
    const tool = executeTool(okBackend)
    const registry = createToolRegistry()
    registry.register(tool)
    const prepared = registry.prepare({
      toolId: tool.id,
      version: '1.0.0',
      argumentsJson: JSON.stringify({ script: { language: 'javascript', source: 'void 0' }, inputs: [] }),
      allowedTools: [tool.id]
    })
    if (!prepared.ok) throw new Error(prepared.code)
    expect(await registry.executePrepared(prepared.call, context())).toMatchObject({
      ok: false,
      code: 'TOOL_INPUT_INVALID'
    })
  })
})

describe('sandbox tool exports', () => {
  it('exposes the shared tool collection without a single-entry execute factory', async () => {
    const module = await import('../tool')
    expect('createSandboxExecuteTool' in module).toBe(false)
    expect(createSandboxTools(okBackend).map((tool) => tool.id)).toEqual([
      SANDBOX_APPEND_SCRIPT_TOOL_ID,
      SANDBOX_EXECUTE_TOOL_ID
    ])
  })
})
