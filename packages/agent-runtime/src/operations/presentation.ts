import { agentOperationContentSchema, agentOperationKindSchema } from '@agent2live/contracts'
import { z } from 'zod'
import type { AgentOperationContent, AgentOperationKind } from './model'

export interface OperationPresentation {
  kind: AgentOperationKind
  title: string
  subtitle: string | null
  content: AgentOperationContent[]
}

export const toolProgressSchema = z
  .object({
    message: z.string().min(1).max(400),
    fraction: z.number().min(0).max(1).optional(),
    phase: z.enum(['working', 'waiting-user']).optional()
  })
  .strict()
export type ToolProgress = z.infer<typeof toolProgressSchema>

export interface ToolUI<I, O> {
  pending(input: I): OperationPresentation
  progress?(input: I, progress: ToolProgress): OperationPresentation
  success?(input: I, output: O): OperationPresentation
  failure?(input: I | undefined, error: { code: string }): OperationPresentation
}

const presentationSchema = z
  .object({
    kind: agentOperationKindSchema,
    title: z.string().min(1).max(200),
    subtitle: z.string().max(400).nullable(),
    content: z.array(agentOperationContentSchema).max(64)
  })
  .strict()

/** 展示代码异常或超限不能改变工具执行结果。 */
export function safeToolView(render: () => OperationPresentation): OperationPresentation | undefined {
  try {
    const view = presentationSchema.safeParse(render())
    if (view.success && Buffer.byteLength(JSON.stringify(view.data)) <= 64 * 1024) return view.data
  } catch {
    // 工具展示失败时使用运行时通用摘要。
  }
  return undefined
}

/** 不需要参数或结果正文的工具可声明稳定语义，未声明的状态沿用 pending 展示。 */
export function staticToolUI(
  kind: AgentOperationKind,
  title: string
): { pending: () => OperationPresentation } {
  return { pending: () => ({ kind, title, subtitle: null, content: [] }) }
}

/** 仅使用可信的注册工具 ID；不读取未经校验的参数或模型猜测的名称。 */
export function genericToolView(toolId?: string): OperationPresentation {
  return {
    kind: 'other',
    title: toolId ? `工具 · ${toolId.slice(0, 160)}` : '未注册工具',
    subtitle: null,
    content: []
  }
}
