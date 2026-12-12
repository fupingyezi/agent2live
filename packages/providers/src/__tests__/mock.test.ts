import { describe, expect, it } from 'vitest'
import { createMockChatProvider } from '../mock'
import type { ChatRequest } from '../types'

function marker(payload: unknown): string {
  return `AGENT2LIVE_MOCK_TOOL=${Buffer.from(JSON.stringify(payload)).toString('base64url')}`
}

const tools: ChatRequest['tools'] = [
  {
    type: 'function',
    function: {
      name: 'calc.eval',
      description: '受限表达式计算',
      parameters: {
        type: 'object',
        properties: { expr: { type: 'string' } },
        required: ['expr']
      }
    }
  }
]

const envelope = {
  steps: [{ name: 'calc.eval', arguments: { expr: '1+1' } }],
  finalOutput: { answer: 2 }
}

const BOARD_PROMPT_SYSTEM =
  'You write one complete production prompt for a single-character Live2D reference artwork.'

function boardPromptRequest(feedback: string): ChatRequest {
  return {
    messages: [
      { role: 'system', content: BOARD_PROMPT_SYSTEM },
      { role: 'user', content: `## source-prompt\n(none)\n\n## feedback\n${feedback}` }
    ]
  }
}

describe('mock board prompt', () => {
  it('returns the six-section prompt and exposes hand feedback as a two-section revision', async () => {
    const provider = createMockChatProvider()
    const base = await provider.generate(boardPromptRequest('(none)'), { requestId: 'b1' })
    const basePrompt = (JSON.parse(base.text) as { schemaVersion: string; prompt: string }).prompt

    expect(JSON.parse(base.text)).toMatchObject({ schemaVersion: 'live2d-board-prompt/1' })
    expect(basePrompt).toContain('【角色与气质】')
    expect(basePrompt).toContain('【背景与输出】')

    const revised = await provider.generate(boardPromptRequest('手被袖子挡住了，让它露出来'), {
      requestId: 'b2'
    })
    const revisedPrompt = (JSON.parse(revised.text) as { prompt: string }).prompt

    expect(revisedPrompt).toContain('露出整段手腕与前臂的转折')
    expect(revisedPrompt).not.toBe(basePrompt)
  })
})

describe('mock chat tool round-trip', () => {
  it('emits the first pending tool call', async () => {
    const provider = createMockChatProvider()
    const result = await provider.generate(
      { messages: [{ role: 'user', content: marker(envelope) }], tools },
      { requestId: 't1' }
    )
    expect(result.toolCalls).toHaveLength(1)
    expect(result.toolCalls![0]!.name).toBe('calc.eval')
    expect(JSON.parse(result.toolCalls![0]!.argumentsJson)).toEqual({ expr: '1+1' })
    expect(result.text).toBe('')
  })

  it('returns finalOutput after the tool result arrives', async () => {
    const provider = createMockChatProvider()
    const result = await provider.generate(
      {
        messages: [
          { role: 'user', content: marker(envelope) },
          {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'call_1', name: 'calc.eval', argumentsJson: '{}' }]
          },
          { role: 'tool', toolCallId: 'call_1', content: '{"value":2}' }
        ],
        tools
      },
      { requestId: 't2' }
    )
    expect(result.toolCalls ?? []).toHaveLength(0)
    expect(JSON.parse(result.text)).toEqual({ answer: 2 })
  })

  it('does not emit tool calls without tools in the request', async () => {
    const provider = createMockChatProvider()
    const result = await provider.generate(
      { messages: [{ role: 'user', content: marker(envelope) }] },
      { requestId: 't3' }
    )
    expect(result.toolCalls ?? []).toHaveLength(0)
  })
})
