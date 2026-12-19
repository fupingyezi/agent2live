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

function mockToolSpec(name: string) {
  return {
    type: 'function' as const,
    function: { name, description: name, parameters: { type: 'object', properties: {} } }
  }
}

function toolOutputMessage(output: Record<string, unknown>) {
  return { role: 'tool' as const, content: JSON.stringify({ ok: true, output }) }
}

describe('mock live2d layer single-agent workflow', () => {
  it('requests preview, validate and then returns a proposal', async () => {
    const provider = createMockChatProvider()
    const tools = [mockToolSpec('layer.preview'), mockToolSpec('layer.validate')]
    const base = [
      {
        role: 'system' as const,
        content: 'You are the Live2D layer editor agent for one frozen layers document.'
      },
      {
        role: 'user' as const,
        content: [
          'intent=把身体图层重命名',
          'documentId=doc_layers kind=layers',
          'projectVersionId=ver_1',
          'baseRowVersion=3',
          `baseContentHash=${'a'.repeat(64)}`,
          'targetLayerIds=l_body'
        ].join('\n')
      }
    ]
    const preview = await provider.generate({ messages: base, tools }, { requestId: 'wf-layer-1' })
    expect(preview.toolCalls?.[0]?.name).toBe('layer.preview')
    const previewMessage = toolOutputMessage({
      schemaVersion: 'live2d-layer-preview/1',
      beforeAssetId: 'before',
      afterAssetId: 'after'
    })
    const validate = await provider.generate(
      { messages: [...base, previewMessage], tools },
      { requestId: 'wf-layer-2' }
    )
    expect(validate.toolCalls?.[0]?.name).toBe('layer.validate')
    const validationMessage = toolOutputMessage({
      schemaVersion: 'live2d-layer-validation/1',
      ok: true,
      issues: []
    })
    const final = await provider.generate(
      { messages: [...base, previewMessage, validationMessage], tools },
      { requestId: 'wf-layer-3' }
    )
    expect(JSON.parse(final.text)).toMatchObject({
      intent: '把身体图层重命名',
      operations: [{ type: 'rename_layer', layerId: 'l_body' }],
      evidence: { previewAssetIds: ['before', 'after'] }
    })
  })
})

describe('mock live2d rig single-agent workflow', () => {
  it('requests read, validate, preview and then returns a proposal', async () => {
    const provider = createMockChatProvider()
    const tools = [
      mockToolSpec('rig.read_state'),
      mockToolSpec('rig.validate'),
      mockToolSpec('rig.preview_proposals')
    ]
    const base = [
      {
        role: 'system' as const,
        content: 'You are the Live2D rig editor agent for one frozen rig document.'
      },
      {
        role: 'user' as const,
        content: [
          'intent=调整眨眼',
          'documentId=doc_rig kind=rig',
          'projectVersionId=ver_1',
          'baseRowVersion=3',
          `baseContentHash=${'a'.repeat(64)}`,
          'targetPartIds=part_eyes',
          'parameter=p_eye_l'
        ].join('\n')
      }
    ]
    const read = await provider.generate({ messages: base, tools }, { requestId: 'wf-rig-1' })
    expect(read.toolCalls?.[0]?.name).toBe('rig.read_state')
    const summary = toolOutputMessage({ schemaVersion: 'live2d-rig-summary/1' })
    const validate = await provider.generate(
      { messages: [...base, summary], tools },
      { requestId: 'wf-rig-2' }
    )
    expect(validate.toolCalls?.[0]?.name).toBe('rig.validate')
    const validation = toolOutputMessage({
      schemaVersion: 'live2d-rig-validation/1',
      ok: true,
      issues: []
    })
    const preview = await provider.generate(
      { messages: [...base, summary, validation], tools },
      { requestId: 'wf-rig-3' }
    )
    expect(preview.toolCalls?.[0]?.name).toBe('rig.preview_proposals')
    const previewMessage = toolOutputMessage({
      schemaVersion: 'live2d-rig-preview/1',
      beforeAssetIds: ['before'],
      afterAssetIds: ['after']
    })
    const final = await provider.generate(
      { messages: [...base, summary, validation, previewMessage], tools },
      { requestId: 'wf-rig-4' }
    )
    expect(JSON.parse(final.text)).toMatchObject({
      intent: '调整眨眼',
      operations: [{ type: 'set_parameter', parameterId: 'p_eye_l' }],
      evidence: { previewAssetIds: ['before', 'after'] }
    })
  })
})
