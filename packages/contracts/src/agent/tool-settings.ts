import { z } from 'zod'
import type { ApprovalReviewKind } from './agent'

export const toolSettingSchema = z
  .object({
    assistant: z.enum([
      'pet.direct_chat',
      'agent.debug.chat',
      'artwork.prompt.suggestion',
      'live2d.layers.optimize'
    ]),
    feature: z.enum(['files', 'web', 'sandbox', 'task', 'memory', 'bash']),
    enabled: z.boolean(),
    version: z.number().int().nonnegative()
  })
  .strict()

export type ToolSetting = z.infer<typeof toolSettingSchema>

export type AssistantToolStatus = ToolSetting & { reason: string | null }

export interface PendingToolReview {
  id: string
  toolId: string
  assistant: string
  scopeId: string
  preview: string
  surface: 'review'
  reviewKind: ApprovalReviewKind
}
