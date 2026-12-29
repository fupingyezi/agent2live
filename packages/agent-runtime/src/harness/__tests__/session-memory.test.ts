import { describe, expect, it } from 'vitest'
import type { AgentMessage } from '../../loop/messages'
import type { AgentRunRecord } from '../../ports/store'
import type { PersistedAgentEvent } from '../../events/types'
import { buildSessionWindow, deterministicSessionFacts, projectSessionMemory } from '../session-memory'

function run(id: string, createdAt: number, layerId: string): AgentRunRecord {
  return {
    id,
    sessionId: 'ases_1',
    parentRunId: null,
    parentSessionId: null,
    causedByRunId: null,
    depth: 0,
    definitionId: 'live2d.layers.optimize',
    definitionVersion: '1.0.0',
    scope: { kind: 'live2dDocument', id: 'doc_1' },
    status: 'completed',
    inputHash: 'a'.repeat(64),
    context: { intent: `调整 ${layerId}`, targetLayerIds: [layerId] },
    baseHashes: {},
    provider: { connectionId: 'conn_1', modelId: 'model_1' },
    output: {
      kind: 'proposal',
      proposalSchema: 'live2d-layer-agent-proposal/1',
      proposalHash: 'b'.repeat(64),
      payload: {
        intent: `调整 ${layerId}`,
        operations: [{ type: 'set_opacity', layerId, opacity: 0.7 }],
        evidence: { summary: `${layerId} 透明度已降低`, previewAssetIds: [] }
      }
    },
    errorCode: null,
    createdAt,
    finishedAt: createdAt + 1
  }
}

function eventsFor(runId: string, base: number): PersistedAgentEvent[] {
  return [
    {
      schemaVersion: 'agent-chunk/2',
      surfaceOp: 'none',
      eventId: `aevt_${String(base + 1)}`,
      runId,
      parentRunId: null,
      seq: 1,
      emittedAt: base + 1,
      eventHash: 'c'.repeat(64),
      kind: 'user.message',
      payload: {
        kind: 'user.message',
        message: {
          text: '参考这张眼睛高光图',
          images: [
            {
              assetId: `ast_${runId}`,
              mimeType: 'image/png',
              hash: 'd'.repeat(64)
            }
          ]
        },
        source: 'input',
        contextHash: 'e'.repeat(64)
      }
    },
    {
      schemaVersion: 'agent-chunk/2',
      surfaceOp: 'none',
      eventId: `aevt_${String(base + 2)}`,
      runId,
      parentRunId: null,
      seq: 2,
      emittedAt: base + 2,
      eventHash: 'c'.repeat(64),
      kind: 'assistant.message',
      payload: {
        kind: 'assistant.message',
        text: '',
        toolCalls: [{ id: 'call_1', name: 'layer.preview', argumentsJson: '{}' }]
      }
    },
    {
      schemaVersion: 'agent-chunk/2',
      surfaceOp: 'none',
      eventId: `aevt_${String(base + 3)}`,
      runId,
      parentRunId: null,
      seq: 3,
      emittedAt: base + 3,
      eventHash: 'c'.repeat(64),
      kind: 'tool.result',
      payload: {
        kind: 'tool.result',
        callId: 'call_1',
        result: { beforeAssetId: `ast_${runId}_before`, afterAssetId: `ast_${runId}_after` }
      }
    }
  ]
}

describe('deterministicSessionFacts', () => {
  it('extracts intent, result and operations from completed roots', () => {
    const facts = deterministicSessionFacts([run('arun_1', 10, 'eye')])
    expect(facts.map((fact) => fact.kind)).toEqual(['intent', 'operation', 'result'])
    expect(facts[1]).toMatchObject({
      runId: 'arun_1',
      kind: 'operation',
      layerIds: ['eye'],
      text: 'set_opacity layer=eye opacity=0.7'
    })
  })
})

describe('projectSessionMemory', () => {
  it('strips old image bytes, leaves references and keeps tool pairs', () => {
    const runs = [run('arun_1', 10, 'eye'), run('arun_2', 20, 'hair'), run('arun_3', 30, 'face')]
    const projection = projectSessionMemory({
      runs,
      events: runs.flatMap((item, index) => eventsFor(item.id, index * 10)),
      tailTokens: 400
    })

    expect(projection.checkedMessages.every((message) => message.images === undefined)).toBe(true)
    expect(projection.checkedMessages.map((message) => message.text).join('\n')).toContain(
      'imageRef=ast_arun_1'
    )
    const tool = projection.checkedMessages.find((message) => message.role === 'tool')
    expect(tool?.text).toContain('ast_arun_1_before')
    expect(tool?.text).toContain('ast_arun_1_after')
    const toolIndex = projection.checkedMessages.findIndex((message) => message.role === 'tool')
    expect(
      projection.checkedMessages
        .slice(0, toolIndex)
        .some(
          (message) => message.role === 'assistant' && message.toolCalls?.some((call) => call.id === 'call_1')
        )
    ).toBe(true)
    expect(projection.images.map((image) => image.assetId)).toContain('ast_arun_1')
    expect(projection.throughRunId).toBe('arun_3')
  })

  it('hashes identical inputs equally and changes with facts or image descriptions', () => {
    const runs = [run('arun_1', 10, 'eye')]
    const events = eventsFor('arun_1', 0)
    const first = projectSessionMemory({ runs, events, tailTokens: 4_000 })
    const second = projectSessionMemory({ runs, events, tailTokens: 4_000 })
    const changedRuns = [{ ...runs[0]!, context: { intent: '降低眼睛高光', targetLayerIds: ['eye'] } }]
    const changed = projectSessionMemory({ runs: changedRuns, events, tailTokens: 4_000 })

    expect(first.sourceHash).toBe(second.sourceHash)
    expect(changed.sourceHash).not.toBe(first.sourceHash)
  })
})

describe('buildSessionWindow', () => {
  it('retains the last two runs even when the token budget is tiny', () => {
    const messages: AgentMessage[] = [
      { role: 'user', text: 'run1' },
      { role: 'assistant', text: 'answer1' },
      { role: 'user', text: 'run2' },
      { role: 'assistant', text: 'answer2' },
      { role: 'user', text: 'run3' },
      { role: 'assistant', text: 'answer3' }
    ]
    const window = buildSessionWindow({
      messages,
      runBoundaries: [
        { runId: 'arun_1', start: 0, end: 1 },
        { runId: 'arun_2', start: 2, end: 3 },
        { runId: 'arun_3', start: 4, end: 5 }
      ],
      tailTokens: 1
    })
    expect(window.map((message) => message.text)).toEqual(['run2', 'answer2', 'run3', 'answer3'])
  })
})
