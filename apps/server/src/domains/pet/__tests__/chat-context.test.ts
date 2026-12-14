import { describe, expect, it } from 'vitest'
import { newId } from '@agent2live/contracts'
import { petDirectChatProjection } from '../agent-definitions'

describe('petDirectChatProjection', () => {
  it('projects persona, actions, memory, history, time, and input in a fixed order', () => {
    const sections = petDirectChatProjection({
      petId: newId('pet'),
      runtimeBindingId: newId('runtimeBinding'),
      personaVersionId: newId('personaVersion'),
      personaPromptHash: '0'.repeat(64),
      memorySpaceId: newId('memorySpace'),
      time: '2026-12-14T12:00:00.000Z',
      timezone: 'Asia/Shanghai',
      personaPrompt: '你是紫苑。',
      retrievedMemories: ['- user likes deepseek'],
      sessionSummary: '用户正在准备面试',
      recentMessages: ['user: 上一轮'],
      message: '本轮问题'
    })

    expect(sections.map((section) => section.id)).toEqual([
      'persona',
      'runtime-actions',
      'long-term-memory',
      'session-summary',
      'recent-messages',
      'runtime-time',
      'user-message'
    ])
    expect(sections[6]?.text).toBe('本轮问题')
    expect(sections[5]?.text).toContain('Asia/Shanghai')
  })
})
