import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import type { AgentDefinition } from '../contracts'
import { createDefaultPolicyEngine } from '../policy/engine'
import { createToolRegistry } from '../tools/registry'
import type { SandboxBackend, SandboxRunInput } from './backend'
import { createSandboxExecuteTool } from './tool'

function context() {
  return {
    runId: 'arun_1',
    callId: 'call_1',
    signal: new AbortController().signal,
    clock: { now: () => 1000 },
    budget: { remainingContextTokens: 16_000 }
  }
}

async function runTool(tool: ReturnType<typeof createSandboxExecuteTool>, input: unknown) {
  const registry = createToolRegistry()
  registry.register(tool)
  const prepared = registry.prepare({
    toolId: 'sandbox.execute_script',
    version: '1.0.0',
    argumentsJson: JSON.stringify(input),
    allowedTools: ['sandbox.execute_script']
  })
  if (!prepared.ok) return prepared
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
  executionMode: 'model',
  systemPolicy: '',
  allowedTools: ['sandbox.execute_script'],
  outputSchema: z.object({}),
  proposalSchema: 'sandbox-proposal/1',
  ambiguityPolicy: 'fail_with_questions',
  projection: null,
  limits: { maxSteps: 1, maxWallTimeMs: 1000, maxToolCalls: 1 }
}

describe('sandbox.execute_script', () => {
  it('passes script and inputs to the backend and returns the manifest', async () => {
    const outcome = await runTool(createSandboxExecuteTool(okBackend), {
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

  it('declares a proposal side effect and no per-call approval, proof, or scope', () => {
    const registry = createToolRegistry()
    registry.register(createSandboxExecuteTool(okBackend))
    const spec = registry.resolve('sandbox.execute_script')
    expect(spec).toMatchObject({
      id: 'sandbox.execute_script',
      version: '1.0.0',
      sideEffect: 'proposal',
      approval: 'never',
      proof: 'none'
    })
    expect(spec?.scope).toBeUndefined()
  })

  it('is allowed by the default policy without scope, proof, or approval', () => {
    const registry = createToolRegistry()
    registry.register(createSandboxExecuteTool(okBackend))
    const spec = registry.resolve('sandbox.execute_script')!
    const decision = createDefaultPolicyEngine().decide({
      run: { id: 'arun_1', scope: { kind: 'artProject', id: 'ap_1' }, baseHashes: {} },
      tool: {
        id: spec.id,
        sideEffect: spec.sideEffect,
        approval: spec.approval,
        proof: spec.proof ?? 'none'
      },
      binding: null,
      definition
    })
    expect(decision).toEqual({ outcome: 'allow', rule: 'DEFAULT_ALLOW' })
  })

  it('fails closed when the sandbox is unavailable', async () => {
    const outcome = await runTool(
      createSandboxExecuteTool({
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
      createSandboxExecuteTool({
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
    const outcome = await runTool(createSandboxExecuteTool(okBackend), {
      script: { language: 'javascript', source: 'void 0' },
      inputs: [{ assetId: 'ast_1', name: '../x' }]
    })
    expect(outcome).toMatchObject({ ok: false, code: 'TOOL_INPUT_INVALID' })
  })
})
