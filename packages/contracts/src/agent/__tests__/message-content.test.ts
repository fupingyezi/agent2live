import { describe, expect, it } from 'vitest'
import {
  looksStructuredAgentText,
  readAgentMessageOutput,
  readAgentMessageText,
  structuredAgentValueOf
} from '../message-content'

describe('structuredAgentValueOf', () => {
  it('parses plain, fenced and embedded JSON values', () => {
    expect(structuredAgentValueOf('{"a":1}')).toEqual({ a: 1 })
    expect(structuredAgentValueOf('```json\n[1,2]\n```')).toEqual([1, 2])
    expect(structuredAgentValueOf('结果如下：{"ok":true}')).toEqual({ ok: true })
  })

  it('returns null for primitives and broken JSON', () => {
    expect(structuredAgentValueOf('hello')).toBeNull()
    expect(structuredAgentValueOf('{"a":')).toBeNull()
  })
})

describe('looksStructuredAgentText', () => {
  it('detects JSON-shaped prose without parsing it', () => {
    expect(looksStructuredAgentText('{"a":')).toBe(true)
    expect(looksStructuredAgentText('普通回复')).toBe(false)
  })
})

describe('readAgentMessageText', () => {
  it('reads the text of a message contract payload', () => {
    expect(readAgentMessageText('{"kind":"message","text":"你好呀"}')).toBe('你好呀')
    expect(readAgentMessageText('```json\n{"kind":"message","text":"多行\\n回复"}\n```')).toBe('多行\n回复')
  })

  it('rejects structured payloads that are not a message contract', () => {
    expect(readAgentMessageText('{"kind":"message","text":1}')).toBeNull()
    expect(readAgentMessageText('{"intent":"x","summary":"y"}')).toBeNull()
    expect(readAgentMessageText('[1,2,3]')).toBeNull()
    expect(readAgentMessageText('普通文本')).toBeNull()
  })
})

describe('readAgentMessageOutput', () => {
  it('reads the message body from a proposal envelope', () => {
    expect(
      readAgentMessageOutput({
        kind: 'proposal',
        proposalSchema: 'pet-direct-chat/1',
        proposalHash: 'a'.repeat(64),
        payload: { kind: 'message', text: '好的。' }
      })
    ).toBe('好的。')
  })

  it('rejects a bare message envelope at the run-output level', () => {
    expect(readAgentMessageOutput({ kind: 'message', text: '记住了。' })).toBeNull()
  })

  it('returns null for other proposal payloads and malformed envelopes', () => {
    expect(
      readAgentMessageOutput({
        kind: 'proposal',
        proposalSchema: 'live2d-layer-agent-proposal/1',
        proposalHash: 'a'.repeat(64),
        payload: { intent: '拆分' }
      })
    ).toBeNull()
    expect(readAgentMessageOutput({ kind: 'proposal', payload: { kind: 'message', text: 1 } })).toBeNull()
    expect(
      readAgentMessageOutput({ kind: 'child_result', payload: { kind: 'message', text: '好的。' } })
    ).toBeNull()
    expect(readAgentMessageOutput(null)).toBeNull()
  })
})
