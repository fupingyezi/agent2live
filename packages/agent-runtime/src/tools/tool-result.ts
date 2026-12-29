import { staticToolUI } from '../operations/presentation'
import { z } from 'zod'
import { AgentRuntimeError } from '../agent/errors'
import { AGENT_TOOL_CONTRACT_OUTPUT_LIMIT, defineTool, type ToolHandle } from './definition'

const MAX_TOOL_RESULT_BYTES = AGENT_TOOL_CONTRACT_OUTPUT_LIMIT

const toolResultReadInputSchema = z
  .object({
    callId: z.string().min(1).max(128)
  })
  .strict()

const toolResultReadOutputSchema = z
  .object({
    callId: z.string().min(1).max(128),
    result: z.unknown()
  })
  .strict()

export interface ToolResultReader {
  read(runId: string, callId: string): Promise<unknown | null>
}

/** 压缩只替换模型视图；原始结果仍可从本 run 的 durable tool.result 按 callId 恢复。 */
export function createToolResultReadTool(reader: ToolResultReader): ToolHandle {
  return defineTool({
    id: 'agent.tool_result.read',
    ui: staticToolUI('read', '读取工具结果'),
    version: '1.0.0',
    description: '按 callId 重新读取当前 Run 已持久化的完整工具结果。',
    inputSchema: toolResultReadInputSchema,
    outputSchema: toolResultReadOutputSchema,
    sideEffect: 'read',
    approval: 'never',
    timeoutMs: 5000,
    maxOutputBytes: MAX_TOOL_RESULT_BYTES,
    concurrency: 'safe',
    execute: async ({ callId }, context) => {
      const result = await reader.read(context.runId, callId)
      if (result === null) {
        throw new AgentRuntimeError('TOOL_NOT_FOUND', { callId })
      }
      return { callId, result }
    }
  })
}
