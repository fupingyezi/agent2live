import { PET_CHAT_USER_SECTION_ID, type CharacterBriefContent } from '@agent2live/contracts'

const MAX_PROMPT_CHARS = 16_000

export const PET_CHAT_RUNTIME_ACTIONS = [
  'Reply in Simplified Chinese unless the user writes another language.',
  'Keep replies short and natural for a desktop chat bubble.',
  'Keep tool calls out of the final message. Do not use markdown fences or claim unlisted memories.',
  'Return exactly one JSON object matching the message output contract.'
].join('\n')

export interface PetChatPromptContext {
  personaPrompt: string
  retrievedMemories: readonly string[]
  sessionSummary?: string | null | undefined
  recentMessages?: readonly string[] | undefined
  time: string
  timezone: string
  message: string
}

export interface PetPromptSection {
  id: string
  kind: 'summary'
  text: string
  diagnostic?: {
    records: number
    historyItems?: Array<{ role: 'system' | 'user' | 'assistant'; text: string }>
  }
}

function recentHistoryItems(messages: readonly string[] = []) {
  const items: Array<{ role: 'user' | 'assistant'; text: string }> = []
  for (const message of messages) {
    const match = /^(user|assistant): ([\s\S]+)$/u.exec(message)
    if (match && (match[1] === 'user' || match[1] === 'assistant')) {
      items.push({ role: match[1], text: match[2]! })
    }
  }
  return items
}

/** 对话投影的固定顺序：人格、动作约束、长期记忆、会话摘要、最近消息、时间、当前输入。 */
export function buildPetChatSections(context: PetChatPromptContext): PetPromptSection[] {
  const memoryText =
    context.retrievedMemories.length === 0
      ? '(none)'
      : context.retrievedMemories.map((item) => `- ${item}`).join('\n')
  const summary = context.sessionSummary?.trim() || '(none)'
  const recent =
    context.recentMessages && context.recentMessages.length > 0
      ? context.recentMessages.map((item) => `- ${item}`).join('\n')
      : '(none)'
  return [
    { id: 'persona', kind: 'summary', text: context.personaPrompt },
    { id: 'runtime-actions', kind: 'summary', text: PET_CHAT_RUNTIME_ACTIONS },
    {
      id: 'long-term-memory',
      kind: 'summary',
      text: memoryText,
      diagnostic: { records: context.retrievedMemories.length }
    },
    {
      id: 'session-summary',
      kind: 'summary',
      text: summary,
      diagnostic: {
        records: context.sessionSummary?.trim() ? 1 : 0,
        historyItems: context.sessionSummary?.trim()
          ? [{ role: 'system', text: context.sessionSummary.trim() }]
          : []
      }
    },
    {
      id: 'recent-messages',
      kind: 'summary',
      text: recent,
      diagnostic: {
        records: context.recentMessages?.length ?? 0,
        historyItems: recentHistoryItems(context.recentMessages)
      }
    },
    {
      id: 'runtime-time',
      kind: 'summary',
      text: `time=${context.time}\ntimezone=${context.timezone}`
    },
    { id: PET_CHAT_USER_SECTION_ID, kind: 'summary', text: context.message }
  ]
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

function list(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

function section(title: string, lines: string[]): string[] {
  const present = lines.filter((line) => line.length > 0)
  return present.length === 0 ? [] : [`[${title}]`, ...present]
}

/** 人格只从冻结的 persona 快照投影，不读取运行时的其他 Pet 或角色版本。 */
export function buildPersonaPrompt(personaJson: string): string {
  let parsed: CharacterBriefContent
  try {
    parsed = JSON.parse(personaJson) as CharacterBriefContent
  } catch {
    throw new Error('pet persona snapshot is not valid JSON')
  }
  const identity = parsed.identity ?? {}
  const personality = parsed.personality ?? {}
  const behavior = parsed.behavior ?? {}
  const background = parsed.background ?? {}
  const appearance = parsed.appearance ?? {}
  const notes = text(parsed.notes)
  const lines = [
    ...section('身份', [
      text(identity.fullName) ?? '',
      text(identity.givenName) ?? '',
      text(identity.age) ?? '',
      text(identity.species) ?? ''
    ]),
    ...section('性格', [text(personality.speechStyle) ?? '', ...list(personality.traits)]),
    ...section('行为', [text(behavior.interactionStyle) ?? '', ...list(behavior.taboos)]),
    ...section('背景', [text(background.summary) ?? '']),
    ...section('外貌', [text(appearance.defaultExpression) ?? '', text(appearance.outfit) ?? '']),
    ...(notes === null ? [] : [`[备注]`, notes])
  ]
  const prompt = lines.join('\n').trim()
  return (prompt.length === 0 ? '你是用户的桌宠角色。' : prompt).slice(0, MAX_PROMPT_CHARS)
}
