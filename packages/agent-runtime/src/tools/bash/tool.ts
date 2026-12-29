import { z } from 'zod'
import { AgentRuntimeError } from '../../agent/errors'
import { defineTool } from '../definition'

const inputSchema = z.object({ command: z.string().min(1).max(4000) }).strict()
const outputSchema = z
  .object({
    exitCode: z.number().int().nullable(),
    stdout: z.string(),
    stderr: z.string(),
    termination: z.enum(['timeout', 'abort', 'limit']).nullable()
  })
  .strict()

export interface ShellExecutor {
  availability(): Promise<{ available: boolean }>
  exec(
    command: string,
    options: { shouldUseSandbox: boolean; signal: AbortSignal }
  ): Promise<z.infer<typeof outputSchema>>
}

export const BASH_TOOL_ID = 'bash.exec'

/** Bash 只能使用宿主注入的隔离 Shell 执行器。 */
export function createBashTool(shell: ShellExecutor) {
  return defineTool({
    id: BASH_TOOL_ID,
    version: '1.0.0',
    inputSchema,
    outputSchema,
    description: '在独立只读系统沙箱中运行受限 Bash 命令，默认禁网，不读取宿主工作区。需要逐次审批。',
    sideEffect: 'read',
    approval: 'always',
    requiresApproval: true,
    capabilities: ['commands'],
    concurrency: 'exclusive',
    timeoutMs: 20_000,
    maxOutputBytes: 100_000,
    approvalReview: 'command',
    approvalPreview: ({ command }) => ['独立临时目录，禁网，禁止写入工作区。', command].join('\n'),
    ui: {
      pending: () => ({ kind: 'execute', title: '运行沙箱命令', subtitle: null, content: [] }),
      success: (_, output) => ({
        kind: 'execute',
        title: '沙箱命令结果',
        subtitle: `退出码 ${output.exitCode ?? '未知'}`,
        content: [{ type: 'terminal', command: '', output: null, exitCode: output.exitCode }]
      })
    },
    async execute({ command }, context) {
      if (!(await shell.availability()).available) throw new AgentRuntimeError('SANDBOX_UNAVAILABLE')
      const result = await shell.exec(command, { shouldUseSandbox: true, signal: context.signal })
      if (result.termination !== null)
        throw new AgentRuntimeError('TOOL_EXECUTION_BLOCKED', { detail: result.termination })
      return result
    }
  })
}
