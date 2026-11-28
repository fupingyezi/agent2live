import { z } from 'zod'
import { AgentRuntimeError } from '../contracts'
import { defineTool, type ToolContext, type ToolHandle } from '../tools/definition'
import { SANDBOX_OUTPUT_NAME, sandboxManifestSchema, type SandboxBackend } from './backend'

const inputSchema = z
  .object({
    script: z
      .object({
        language: z.enum(['typescript', 'javascript']),
        source: z.string().min(1).max(200_000)
      })
      .strict(),
    inputs: z
      .array(
        z
          .object({
            assetId: z.string().min(1).max(64),
            name: z.string().regex(SANDBOX_OUTPUT_NAME)
          })
          .strict()
      )
      .max(16)
  })
  .strict()

const SUSPENDED_TIMEOUT_MS = 150_000

export function createSandboxExecuteTool(backend: SandboxBackend): ToolHandle {
  return defineTool(
    {
      id: 'sandbox.execute_script',
      version: '1.0.0',
      description:
        '在操作系统沙箱中运行一次性 TypeScript/JavaScript 脚本；输入只读，仅 output 可写，禁网禁子进程，产物经校验后进入 staging。',
      inputSchema,
      outputSchema: sandboxManifestSchema,
      parametersJson: {
        type: 'object',
        properties: {
          script: {
            type: 'object',
            properties: {
              language: { enum: ['typescript', 'javascript'] },
              source: { type: 'string' }
            },
            required: ['language', 'source']
          },
          inputs: {
            type: 'array',
            items: {
              type: 'object',
              properties: { assetId: { type: 'string' }, name: { type: 'string' } },
              required: ['assetId', 'name']
            }
          }
        },
        required: ['script']
      },
      // 脚本只能写 staging 产物与证据，读不到业务文档，因此产物必须经 proposal 接受流程才能进入正式文档，
      // 无需逐次审批，也不依赖 scope/base。
      sideEffect: 'proposal',
      approval: 'never',
      proof: 'none',
      timeoutMs: SUSPENDED_TIMEOUT_MS,
      maxOutputBytes: 256_000,
      concurrency: 'exclusive'
    },
    async (input, context: ToolContext) => {
      const availability = await backend.availability()
      if (!availability.available) {
        throw new AgentRuntimeError('SANDBOX_UNAVAILABLE', { reason: availability.reason ?? null })
      }
      const result = await backend.run({
        runId: context.runId,
        toolCallId: context.callId,
        timeoutMs: SUSPENDED_TIMEOUT_MS,
        script: input.script,
        inputs: input.inputs,
        signal: context.signal
      })
      if (!result.ok) {
        throw new AgentRuntimeError(result.code, {
          detail: result.detail ?? null,
          durationMs: result.durationMs,
          exitCode: result.exitCode,
          signal: result.signal
        })
      }
      return result.manifest
    }
  )
}
