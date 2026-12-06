import { describe, expect, it } from 'vitest'
import type { AgentSessionMessage } from '@agent2live/contracts'
import { agentMessageDisplays } from './messages'

function message(overrides: Partial<AgentSessionMessage>): AgentSessionMessage {
  return {
    id: 'msg_1',
    role: 'user',
    source: 'input',
    text: '',
    at: 1,
    runId: 'run_1',
    ...overrides
  } as AgentSessionMessage
}

describe('agentMessageDisplays', () => {
  it('shows only the intent line from a layer task context', () => {
    const displays = agentMessageDisplays(
      [
        message({
          text: '## task\nintent=让脸更柔和\ndocumentId=doc_1 kind=layers\n\n## layers\nlayer=face'
        })
      ],
      { intentKey: 'intent' }
    )

    expect(displays).toEqual([{ id: 'msg_1', role: 'user', text: '让脸更柔和' }])
  })

  it('extracts the feedback section for preparation runs', () => {
    const displays = agentMessageDisplays(
      [message({ text: '## target\ntarget=costume\n\n## feedback\n头发再长一点\n\n## subject\n(none)' })],
      { intentKey: 'feedback' }
    )

    expect(displays[0]?.text).toBe('头发再长一点')
  })

  it('summarizes assistant proposals and board prompts', () => {
    const displays = agentMessageDisplays(
      [
        message({
          id: 'msg_1',
          role: 'assistant',
          text: JSON.stringify({ intent: '柔化', evidence: { summary: '柔化脸部叠层' } })
        }),
        message({
          id: 'msg_2',
          role: 'assistant',
          text: JSON.stringify({ schemaVersion: 'live2d-board-prompt/1', prompt: '一二三四五' })
        })
      ],
      { intentKey: 'intent' }
    )

    expect(displays.map((display) => display.text)).toEqual(['柔化脸部叠层', '角色板提示词已生成（5 字）。'])
  })

  it('collapses repeated step context into one bubble pair', () => {
    const displays = agentMessageDisplays(
      [
        message({ id: 'msg_1', text: 'intent=让脸更柔和' }),
        message({ id: 'msg_2', role: 'assistant', text: '{"evidence":{"summary":"柔化脸部叠层"}}' }),
        message({ id: 'msg_3', text: 'intent=让脸更柔和' }),
        message({ id: 'msg_4', role: 'assistant', text: '{"evidence":{"summary":"柔化脸部叠层"}}' })
      ],
      { intentKey: 'intent' }
    )

    expect(displays.map((display) => display.text)).toEqual(['让脸更柔和', '柔化脸部叠层'])
  })

  it('drops context-only messages without a readable intent or summary', () => {
    const displays = agentMessageDisplays(
      [
        message({ id: 'msg_1', text: 'intent=(none)' }),
        message({ id: 'msg_2', role: 'tool', text: '{"ok":true}', toolCallId: 'call_1' }),
        message({ id: 'msg_3', role: 'assistant', text: '' })
      ],
      { intentKey: 'intent' }
    )

    expect(displays).toEqual([])
  })
})
