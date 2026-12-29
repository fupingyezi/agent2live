import { z } from 'zod'
import { AgentRuntimeError, defineTool, type ToolContext, type ToolHandle } from '@agent2live/agent-runtime'
import {
  SANDBOX_OUTPUT_NAME,
  SANDBOX_TIMEOUT_MS,
  sandboxManifestSchema,
  type SandboxBackend
} from './backend'

/** 脚本正文与分块共享同一硬上限；分块只是绕过单次模型输出预算。 */
export const SANDBOX_MAX_SCRIPT_CHARS = 200_000

/** 单块最大字符数：低于常见 Provider 的单次输出预算，模型不必一次生成整段剧本。 */
export const SANDBOX_SCRIPT_CHUNK_CHARS = 16_000

const scriptSchema = z
  .object({
    language: z.enum(['typescript', 'javascript']),
    source: z.string().min(1).max(SANDBOX_MAX_SCRIPT_CHARS)
  })
  .strict()

const executeInputSchema = z
  .object({
    script: scriptSchema.optional(),
    inputs: z
      .array(
        z
          .object({
            assetId: z.string().min(1).max(64),
            name: z.string().regex(SANDBOX_OUTPUT_NAME)
          })
          .strict()
          .or(
            z
              .object({
                rootId: z.string().uuid(),
                path: z.string().min(1).max(1024),
                name: z.string().regex(SANDBOX_OUTPUT_NAME)
              })
              .strict()
          )
      )
      .max(16)
  })
  .strict()

const appendInputSchema = z
  .object({
    language: z.enum(['typescript', 'javascript']),
    source: z.string().min(1).max(SANDBOX_SCRIPT_CHUNK_CHARS)
  })
  .strict()

const appendOutputSchema = z
  .object({
    language: z.enum(['typescript', 'javascript']),
    chars: z.number().int().positive(),
    chunks: z.number().int().positive()
  })
  .strict()

const SUSPENDED_TIMEOUT_MS = SANDBOX_TIMEOUT_MS

/** 宿主固定提供的沙箱执行工具 id：目录校验与工具注册共用同一常量。 */
export const SANDBOX_EXECUTE_TOOL_ID = 'sandbox.execute_script'

/** 长脚本分块追加工具：只维护本次 run 的临时草稿，不接触沙箱或业务文档。 */
export const SANDBOX_APPEND_SCRIPT_TOOL_ID = 'sandbox.append_script'

interface ScriptDraft {
  language: 'typescript' | 'javascript'
  source: string
  chunks: number
}

const MAX_SCRIPT_DRAFTS = 32

function inputInvalid(reason: string): AgentRuntimeError {
  return new AgentRuntimeError('TOOL_INPUT_INVALID', { reason })
}

function createScriptDrafts(): Map<string, ScriptDraft> {
  return new Map()
}

function draftFor(
  drafts: Map<string, ScriptDraft>,
  runId: string,
  language: ScriptDraft['language']
): ScriptDraft {
  const existing = drafts.get(runId)
  if (existing !== undefined) {
    if (existing.language !== language) {
      throw inputInvalid('script draft language cannot change')
    }
    return existing
  }
  const next = { language, source: '', chunks: 0 }
  drafts.set(runId, next)
  while (drafts.size > MAX_SCRIPT_DRAFTS) {
    const oldest = drafts.keys().next().value
    if (oldest === undefined) break
    drafts.delete(oldest)
  }
  return next
}

function createAppendScriptTool(drafts: Map<string, ScriptDraft>): ToolHandle {
  return defineTool({
    id: SANDBOX_APPEND_SCRIPT_TOOL_ID,
    version: '1.0.0',
    description: '向本次运行的一次性脚本草稿追加一个紧凑分块；达到上限或语言变化会被拒绝。',
    inputSchema: appendInputSchema,
    outputSchema: appendOutputSchema,
    ui: {
      pending: () => ({ kind: 'execute', title: '追加脚本草稿', subtitle: null, content: [] }),
      success: (_, output) => ({
        kind: 'execute',
        title: '脚本草稿已更新',
        subtitle: `${output.chars} 字符`,
        content: []
      })
    },
    sideEffect: 'none',
    approval: 'never',
    timeoutMs: 5000,
    maxOutputBytes: 4096,
    concurrency: 'exclusive',
    execute: async (input, context) => {
      const draft = draftFor(drafts, context.runId, input.language)
      if (draft.source.length + input.source.length > SANDBOX_MAX_SCRIPT_CHARS) {
        throw inputInvalid(`script draft exceeds ${String(SANDBOX_MAX_SCRIPT_CHARS)} characters`)
      }
      draft.source += input.source
      draft.chunks += 1
      return {
        language: draft.language,
        chars: draft.source.length,
        chunks: draft.chunks
      }
    }
  })
}

/** 执行前重新核对已展示的脚本与草稿，宿主仅接收完整校验过的请求。 */
async function executeScript(
  backend: SandboxBackend,
  drafts: Map<string, ScriptDraft>,
  previews: WeakMap<object, string>,
  input: z.infer<typeof executeInputSchema>,
  context: ToolContext
) {
  if (previews.get(input) !== preview(drafts, input, context.runId))
    throw inputInvalid('script preview required')
  previews.delete(input)
  const draft = drafts.get(context.runId)
  const script =
    input.script ??
    (draft === undefined
      ? null
      : {
          language: draft.language,
          source: draft.source
        })
  if (script === null || script.source.length === 0) {
    throw inputInvalid('execute_script requires inline script or an appended script draft')
  }
  const availability = await backend.availability()
  if (!availability.available) {
    throw new AgentRuntimeError('SANDBOX_UNAVAILABLE', { reason: availability.reason ?? null })
  }
  let result
  try {
    result = await backend.run({
      runId: context.runId,
      toolCallId: context.callId,
      timeoutMs: SUSPENDED_TIMEOUT_MS,
      script,
      inputs: input.inputs,
      signal: context.signal
    })
  } finally {
    drafts.delete(context.runId)
  }
  if (!result.ok) {
    throw new AgentRuntimeError(result.code, {
      detail: result.detail ?? null,
      ...(result.stderrPreview === undefined ? {} : { stderrPreview: result.stderrPreview }),
      durationMs: result.durationMs,
      exitCode: result.exitCode,
      signal: result.signal
    })
  }
  return result.manifest
}

function createExecuteTool(backend: SandboxBackend, drafts: Map<string, ScriptDraft>): ToolHandle {
  const previews = new WeakMap<object, string>()
  return defineTool({
    id: SANDBOX_EXECUTE_TOOL_ID,
    version: '1.0.0',
    description:
      '在操作系统沙箱中运行一次性 TypeScript/JavaScript 脚本，可执行内联正文或先由 sandbox.append_script 累积的分块草稿；输入只读，仅 output 可写，禁网禁子进程。',
    inputSchema: executeInputSchema,
    outputSchema: sandboxManifestSchema,
    ui: {
      pending: () => ({ kind: 'execute', title: '运行隔离脚本', subtitle: null, content: [] }),
      success: (_, output) => ({
        kind: 'execute',
        title: '脚本运行完成',
        subtitle: `${output.outputs.length} 个产物`,
        content: output.outputs.map((entry) => ({
          type: 'image',
          assetId: entry.assetId,
          mimeType: entry.mediaType,
          filename: entry.name
        }))
      }),
      failure: () => ({ kind: 'execute', title: '隔离脚本失败', subtitle: null, content: [] })
    },
    // 脚本只能写 staging 产物与证据，读不到业务文档，因此产物必须经 proposal 接受流程才能进入正式文档，
    // 批准只对本次展示的脚本和输入有效。
    sideEffect: 'proposal',
    capabilities: ['commands'],
    approval: 'always',
    approvalReview: 'script',
    approvalPreview(input, runId) {
      const text = preview(drafts, input, runId)
      previews.set(input, text)
      return text
    },
    timeoutMs: SUSPENDED_TIMEOUT_MS,
    maxOutputBytes: 256_000,
    concurrency: 'exclusive',
    // 沙箱产物都是图：不声明就等于脚本画的中间图永远进不了下一步。
    mediaOutputs: (output) => {
      const parsed = sandboxManifestSchema.safeParse(output)
      if (!parsed.success) return []
      return parsed.data.outputs.map((entry) => ({
        assetId: entry.assetId,
        mimeType: entry.mediaType,
        label: `脚本产物 ${entry.name}`
      }))
    },
    execute: (input, context) => executeScript(backend, drafts, previews, input, context)
  })
}

/** 两个沙箱工具共享分块草稿；宿主统一注册工具集合，才能执行追加后的正文。 */
export function createSandboxTools(backend: SandboxBackend): readonly ToolHandle[] {
  const drafts = createScriptDrafts()
  return [createAppendScriptTool(drafts), createExecuteTool(backend, drafts)]
}

function preview(drafts: Map<string, ScriptDraft>, input: z.infer<typeof executeInputSchema>, runId: string) {
  const script = input.script ?? drafts.get(runId)
  return [runId, JSON.stringify(input.inputs, null, 2), script?.language, script?.source].join('\n')
}
