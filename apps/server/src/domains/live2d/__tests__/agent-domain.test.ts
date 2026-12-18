import { describe, expect, it } from 'vitest'
import { createLive2DHostDomain } from '../agent-domain'

describe('live2d session user message', () => {
  const domain = createLive2DHostDomain({ documents: {} as never })

  it('reads the layer or rig intent and the preparation feedback as the user turn', () => {
    expect(domain.extractUserMessage?.({ intent: '拆分裙子' })).toBe('拆分裙子')
    expect(domain.extractUserMessage?.({ feedback: '头发再长一点' })).toBe('头发再长一点')
    expect(domain.extractUserMessage?.({})).toBeNull()
    expect(domain.extractUserMessage?.({ intent: '' })).toBeNull()
  })
})
