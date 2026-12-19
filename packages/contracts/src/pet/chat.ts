import { z } from 'zod'

/** 桌宠快捷聊天与完整对话共用的 Agent 会话 entrypoint 与 scope 种类。 */
export const PET_CHAT_ENTRYPOINT = 'pet.chat'

export const PET_CHAT_SCOPE_KIND = 'pet'

/** 桌宠拼装上下文里承载当前用户输入的投影段 id。 */
export const PET_CHAT_USER_SECTION_ID = 'user-message'

/** 从桌宠拼装上下文里读取用户输入；无 section 结构的普通文本按用户输入本身处理。 */
export function petChatUserText(contextText: string): string | null {
  const marker = `## ${PET_CHAT_USER_SECTION_ID}\n`
  const start = contextText.startsWith(marker)
    ? 0
    : (() => {
        const index = contextText.indexOf(`\n\n${marker}`)
        return index >= 0 ? index + 2 : -1
      })()
  if (start >= 0) {
    const contentStart = start + marker.length
    const next = contextText.indexOf('\n\n## ', contentStart)
    const content = contextText.slice(contentStart, next >= 0 ? next : undefined).trim()
    return content.length > 0 ? content : null
  }
  if (contextText.startsWith('## ') || contextText.includes('\n\n## ')) return null
  const trimmed = contextText.trim()
  return trimmed.length > 0 ? trimmed : null
}

/** 桌宠聊天指定的供应商连接与模型；省略时由服务端按默认配置选择。 */
export const petChatProviderSchema = z
  .object({
    connectionId: z.string().min(1).max(64),
    modelId: z.string().min(1).max(128)
  })
  .strict()

export type PetChatProvider = z.infer<typeof petChatProviderSchema>

/** 发起聊天请求：sessionId 省略时新建会话，timezone 用于时间相关的提示词上下文。 */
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
