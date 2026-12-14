import { z } from 'zod'

/** 桌宠快捷聊天与完整对话共用的 Agent 会话表面与 scope 种类。 */
export const PET_CHAT_SURFACE = 'pet.chat'

export const PET_CHAT_SCOPE_KIND = 'pet'

export const petChatProviderSchema = z
  .object({
    connectionId: z.string().min(1).max(64),
    modelId: z.string().min(1).max(128)
  })
  .strict()

export type PetChatProvider = z.infer<typeof petChatProviderSchema>

export const startPetChatInputSchema = z
  .object({
    message: z.string().trim().min(1).max(8000),
    sessionId: z.string().min(1).max(64).optional(),
    provider: petChatProviderSchema.optional(),
    timezone: z
      .string()
      .regex(/^[A-Za-z0-9_+/-]{1,64}$/)
      .optional()
  })
  .strict()

export type StartPetChatInput = z.infer<typeof startPetChatInputSchema>

export interface StartPetChatResult {
  sessionId: string
  runId: string
  model: { connectionId: string; modelId: string }
}
