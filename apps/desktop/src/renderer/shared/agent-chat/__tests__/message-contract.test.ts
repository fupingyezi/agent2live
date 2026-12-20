import { describe, expect, it } from 'vitest'
import type { AgentRunStreamItem } from '../api'
import { agentMessageText, replyTextFromRunEvents, streamingAgentMessageText } from '../message-contract'

function durable(seq: number, kind: string, payload: Record<string, unknown>): AgentRunStreamItem {
  return {
    kind: 'durable',
    event: {
      schemaVersion: 'agent-chunk/2',
      surfaceOp: 'none',
      eventId: `evt_${String(seq)}`,
      runId: 'run_1',
      parentRunId: null,
      seq,
      kind,
      emittedAt: seq,
      eventHash: 'a'.repeat(64),
      payload
    }
  }
}

function delta(seq: number, text: string, stepIndex?: number): AgentRunStreamItem {
  return {
    kind: 'live',
    event: {
      runId: 'run_1',
      kind: 'message.delta',
      payload: { kind: 'message.delta', text, ...(stepIndex === undefined ? {} : { stepIndex }) },
      emittedAt: seq
    }
  }
}

function finished(): AgentRunStreamItem {
  return { kind: 'finished', runId: 'run_1', status: 'completed' }
}

describe('agentMessageText', () => {
  it('reads the text field of a complete message contract', () => {
    expect(agentMessageText('{"kind":"message","text":"你好呀"}')).toBe('你好呀')
    expect(agentMessageText('```json\n{"kind":"message","text":"围栏回复"}\n```')).toBe('围栏回复')
  })

  it('sanitizes plain assistant text and message text', () => {
    expect(agentMessageText('已生成预览 https://example.com/one')).toBe('已生成预览 [url]')
    expect(agentMessageText('{"kind":"message","text":"见 https://example.com/x"}')).toBe('见 [url]')
  })

  it('keeps long assistant replies untruncated', () => {
    const long = '完整的回复内容'.repeat(1_000)
    expect(agentMessageText(JSON.stringify({ kind: 'message', text: long }))).toBe(long)
    expect(streamingAgentMessageText(`{"kind":"message","text":"${long}`)).toBe(long)
  })

  it('drops structured results that are not a message contract', () => {
    expect(agentMessageText('{"intent":"拆分","operations":[]}')).toBeNull()
    expect(agentMessageText('["a","b"]')).toBeNull()
    expect(agentMessageText('{"kind":"message","text":')).toBeNull()
    expect(agentMessageText('')).toBeNull()
  })
})

describe('streamingAgentMessageText', () => {
  it('extracts partial text without exposing raw JSON', () => {
    expect(streamingAgentMessageText('{"kind":"message","text":"你好，今')).toBe('你好，今')
    expect(streamingAgentMessageText('{"kind":"message"')).toBe('')
    expect(streamingAgentMessageText('{"kind":"message","text":')).toBe('')
  })

  it('decodes escaped quotes, newlines and unicode escapes', () => {
    expect(streamingAgentMessageText('{"kind":"message","text":"他说：\\"好\\"\\n下一')).toBe(
      '他说："好"\n下一'
    )
    expect(streamingAgentMessageText('{"kind":"message","text":"\\u4f60\\u597d')).toBe('你好')
    expect(streamingAgentMessageText('{"kind":"message","text":"你好\\u4f')).toBe('你好')
    expect(streamingAgentMessageText('{"kind":"message","text":"尾随\\')).toBe('尾随')
  })

  it('uses the complete parser once the JSON is closed', () => {
    expect(streamingAgentMessageText('{"kind":"message","text":"完成"}')).toBe('完成')
    expect(streamingAgentMessageText('{"kind":"proposal","payload":{}}')).toBe('')
  })
})

describe('replyTextFromRunEvents', () => {
  it('streams extracted text from deltas and settles on the final message', () => {
    const streaming = replyTextFromRunEvents([delta(1, '{"kind":"message",'), delta(2, '"text":"今天')])
    expect(streaming).toBe('今天')

    const settled = replyTextFromRunEvents([
      delta(1, '{"kind":"message","text":"今天'),
      durable(2, 'assistant.message', {
        kind: 'assistant.message',
        text: '{"kind":"message","text":"今天的工作还剩两篇。"}',
        stepIndex: 1
      }),
      finished()
    ])
    expect(settled).toBe('今天的工作还剩两篇。')
  })

  it('follows the latest step when an earlier step was rejected', () => {
    const events: AgentRunStreamItem[] = [
      durable(1, 'assistant.message', {
        kind: 'assistant.message',
        text: '{"kind":"message","text":"旧回复"}',
        stepIndex: 1
      }),
      durable(2, 'output.rejected', { kind: 'output.rejected', attempt: 1, issues: [] }),
      delta(3, '{"kind":"message","text":"新回', 2)
    ]

    expect(replyTextFromRunEvents(events)).toBe('新回')

    events.push(
      durable(4, 'assistant.message', {
        kind: 'assistant.message',
        text: '{"kind":"message","text":"新回复"}',
        stepIndex: 2
      })
    )
    expect(replyTextFromRunEvents(events)).toBe('新回复')
  })

  it('returns empty text instead of raw JSON for invalid settled output', () => {
    const events: AgentRunStreamItem[] = [
      durable(1, 'assistant.message', {
        kind: 'assistant.message',
        text: '{"kind":"message","text":',
        stepIndex: 1
      })
    ]
    expect(replyTextFromRunEvents(events)).toBe('')
    expect(replyTextFromRunEvents([])).toBe('')
  })
})
