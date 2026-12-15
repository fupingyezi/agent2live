import { describe, expect, it } from 'vitest'
import { petChatUserText } from '../chat'

describe('petChatUserText', () => {
  it('extracts the user-message section from an assembled context', () => {
    const context = [
      '## persona',
      '你是紫苑。',
      '## runtime-actions',
      'Reply in Simplified Chinese.',
      '## user-message',
      '今天的工作还剩什么？',
      '## output-contract',
      'Return exactly one JSON object.'
    ].join('\n\n')

    expect(petChatUserText(context)).toBe('今天的工作还剩什么？')
  })

  it('keeps multiline user input until the next section', () => {
    const context = '## persona\n你是紫苑。\n\n## user-message\n第一行\n第二行\n\n## output-contract\njson'
    expect(petChatUserText(context)).toBe('第一行\n第二行')
  })

  it('returns null for structured context that has no user-message section', () => {
    expect(petChatUserText('## persona\n你是紫苑。\n\n## runtime-time\ntime=now')).toBeNull()
  })

  it('treats plain non-section text as the user input itself', () => {
    expect(petChatUserText('  我喜欢简洁  ')).toBe('我喜欢简洁')
    expect(petChatUserText('   ')).toBeNull()
  })
})
