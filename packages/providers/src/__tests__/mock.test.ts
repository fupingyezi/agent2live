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
    expect(basePrompt).not.toContain('两张参考')
    expect(basePrompt).toContain('不拆成多张参考图')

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

describe('mock workflow dispatch', () => {
  it('dispatches layer analysis children before producing a script result', async () => {
    const provider = createMockChatProvider()
    const request: ChatRequest = {
      messages: [
        {
          role: 'system',
          content: 'You are the Live2D layer optimization coordinator for one layers document.'
        },
        {
          role: 'user',
          content: [
            'intent=把身体图层重命名',
            'documentId=doc_layers kind=layers',
            'projectVersionId=ver_1',
            'baseRowVersion=3',
            `baseContentHash=${'a'.repeat(64)}`,
            'targetLayerIds=l_body',
            'selectionMaskAssetId=(none)',
            'selectionLayerId=(none)'
          ].join('\n')
        }
      ],
      tools: [
        {
          type: 'function',
          function: {
            name: 'orchestration.dispatch',
            description: 'dispatch',
            parameters: { type: 'object', properties: {} }
          }
        }
      ]
    }
    const result = await provider.generate(request, { requestId: 'wf-1' })
    const calls = result.toolCalls ?? []
    expect(calls).toHaveLength(3)
    expect(calls.every((call) => call.name === 'orchestration.dispatch')).toBe(true)
    const args = calls.map((call) => JSON.parse(call.argumentsJson) as Record<string, unknown>)
    expect(args.map((entry) => entry['definitionId'])).toEqual([
      'live2d.layers.analyze',
      'live2d.layers.analyze',
      'live2d.layers.analyze'
    ])
    expect(args[0]).toMatchObject({
      nodeType: 'agent',
      writesCandidate: false,
      context: {
        documentId: 'doc_layers',
        targetLayerIds: ['l_body'],
        baseRowVersion: 3
      }
    })
  })

  it('returns child schemas for analyze and verify, and requests preview in the script child', async () => {
    const provider = createMockChatProvider()
    const analyze = await provider.generate(
      {
        messages: [
          { role: 'system', content: 'You are a read-only Live2D layer analyst.' },
          { role: 'user', content: 'documentId=doc_layers\ntargetLayerIds=l_body' }
        ]
      },
      { requestId: 'wf-2' }
    )
    expect(JSON.parse(analyze.text)).toMatchObject({ schemaVersion: 'live2d-layer-analysis/1' })
    const verify = await provider.generate(
      {
        messages: [
          { role: 'system', content: 'You are a read-only Live2D layer verifier.' },
          { role: 'user', content: 'documentId=doc_layers' }
        ]
      },
      { requestId: 'wf-3' }
    )
    expect(JSON.parse(verify.text)).toMatchObject({
      schemaVersion: 'live2d-layer-verification/1',
      passed: true
    })
    const script = await provider.generate(
      {
        messages: [
          { role: 'system', content: 'You are the Live2D layer script author for one layers document.' },
          {
            role: 'user',
            content: [
              'intent=把身体图层重命名',
              'documentId=doc_layers kind=layers',
              'projectVersionId=ver_1',
              'baseRowVersion=3',
              `baseContentHash=${'a'.repeat(64)}`,
              'targetLayerIds=l_body'
            ].join('\n')
          }
        ],
        tools: [
          {
            type: 'function',
            function: {
              name: 'layer.preview',
              description: 'preview',
              parameters: { type: 'object', properties: {} }
            }
          }
        ]
      },
      { requestId: 'wf-4' }
    )
    expect(script.toolCalls?.[0]?.name).toBe('layer.preview')
  })

  it('dispatches rig analysis before edit and verification children', async () => {
    const provider = createMockChatProvider()
    const result = await provider.generate(
      {
        messages: [
          {
            role: 'system',
            content: 'You are the Live2D rig optimization coordinator for one rig document.'
          },
          {
            role: 'user',
            content: [
              'intent=调整眨眼范围',
              'documentId=doc_rig kind=rig',
              'projectVersionId=ver_1',
              'baseRowVersion=2',
              `baseContentHash=${'b'.repeat(64)}`,
              'targetPartIds=part_eyes'
            ].join('\n')
          }
        ],
        tools: [
          {
            type: 'function',
            function: {
              name: 'orchestration.dispatch',
              description: 'dispatch',
              parameters: { type: 'object', properties: {} }
            }
          }
        ]
      },
      { requestId: 'wf-5' }
    )
    const calls = result.toolCalls ?? []
    expect(calls).toHaveLength(2)
    expect(
      calls.map((call) => (JSON.parse(call.argumentsJson) as Record<string, unknown>)['definitionId'])
    ).toEqual(['live2d.rig.analyze', 'live2d.rig.analyze'])
  })
})
