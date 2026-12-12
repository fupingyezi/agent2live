import { describe, expect, it } from 'vitest'
import { createRunInbox } from '../inbox'

describe('RunInbox', () => {
  it('claims steers and injected context once', () => {
    const inbox = createRunInbox()
    inbox.pushSteer('看左手')
    inbox.pushInject('图层 A 已锁定')
    const claimed = inbox.claim()
    expect(claimed).toEqual({ steers: ['看左手'], injected: ['图层 A 已锁定'] })
    expect(inbox.claim()).toEqual({ steers: [], injected: [] })
  })

  it('rejects pushes beyond capacity', () => {
    const inbox = createRunInbox(2)
    inbox.pushSteer('a')
    inbox.pushInject('b')
    expect(() => inbox.pushSteer('c')).toThrowError(/AGENT_INBOX_FULL/)
  })
})
