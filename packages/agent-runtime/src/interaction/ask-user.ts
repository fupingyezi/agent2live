import { z } from 'zod'
import { defineTool, type ToolHandle } from '../tools/definition'

export const askUserQuestionSchema = z
  .object({
    id: z.string().min(1).max(64),
    prompt: z.string().min(1).max(2000),
    type: z.enum(['choice', 'confirm', 'text']),
    options: z.array(z.string().min(1).max(200)).min(2).max(8).optional(),
    defaultValue: z.string().max(2000).nullable().optional()
  })
  .strict()

export const askUserInputSchema = z
  .object({
    questions: z.array(askUserQuestionSchema).min(1).max(8),
    timeoutMs: z.number().int().min(1000).max(600_000)
  })
  .strict()

export type AskUserInput = z.infer<typeof askUserInputSchema>

export const userAnswersSchema = z
  .object({
    answers: z
      .array(
        z
          .object({
            questionId: z.string().min(1).max(64),
            value: z.string().max(2000).nullable(),
            usedDefault: z.boolean()
          })
          .strict()
      )
      .min(1)
      .max(8)
  })
  .strict()

export type UserAnswers = z.infer<typeof userAnswersSchema>

export type SuspendForUser = (input: AskUserInput) => Promise<UserAnswers>

export function createAskUserTool(suspend: SuspendForUser): ToolHandle {
  return defineTool({
    id: 'agent.ask_user',
    ui: {
      pending: () => ({ kind: 'other', title: '等待回答', subtitle: null, content: [] }),
      progress: () => ({ kind: 'other', title: '等待回答', subtitle: '等待用户确认', content: [] })
    },
    version: '1.0.0',
    description: '向本地操作者提出结构化问题并等待回答；不能替代审批。',
    inputSchema: askUserInputSchema,
    outputSchema: userAnswersSchema,
    sideEffect: 'none',
    approval: 'never',
    timeoutMs: 600_000,
    maxOutputBytes: 16_384,
    concurrency: 'exclusive',
    execute: async (input, context) => {
      await context.reportProgress?.({ message: '等待用户确认', phase: 'waiting-user' })
      return suspend(input)
    }
  })
}
