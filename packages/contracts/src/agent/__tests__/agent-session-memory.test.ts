import { describe, expect, it } from 'vitest'
import {
  agentSessionImageSchema,
  agentSessionMemorySchema,
  agentSessionSummaryOutputSchema,
  sessionMemoryFactSchema
} from '../agent-session-memory'

const image = {
  sessionId: 'ases_01J00000000000000000000000',
  assetId: 'ast_01J00000000000000000000000',
  runId: 'arun_01J00000000000000000000000',
  kind: 'user' as const,
  description: '用户提供的高光参考图',
  layerIds: ['layer_eye'],
  createdAt: 1
}

const fact = {
  runId: image.runId,
  kind: 'intent' as const,
  text: '提高眼睛高光',
  layerIds: ['layer_eye']
}

const memory = {
  sessionId: image.sessionId,
  throughRunId: image.runId,
  sourceHash: 'a'.repeat(64),
  summary: '用户希望保留眉毛，只调整眼睛高光。',
  openQuestions: ['是否需要同时调整眼白？'],
  nextStep: '等待用户确认选区。',
  facts: [fact],
  summaryRunId: 'arun_01J00000000000000000000001',
  tokenCount: 1200,
  createdAt: 1,
  updatedAt: 2
}

describe('agent session image schema', () => {
  it('accepts user image indexes', () => {
    expect(agentSessionImageSchema.parse(image).kind).toBe('user')
  })

  it('requires unique layer ids within the supported layer count', () => {
    expect(() =>
      agentSessionImageSchema.parse({
        ...image,
        layerIds: Array.from({ length: 257 }, (_, index) => `layer_${String(index)}`)
      })
    ).toThrow()
    expect(() => agentSessionImageSchema.parse({ ...image, layerIds: ['eye', 'eye'] })).toThrow()
  })
})

describe('session memory fact schema', () => {
  it('accepts a fact with an exact source run', () => {
    expect(sessionMemoryFactSchema.parse(fact)).toEqual(fact)
  })

  it('rejects blank fact text', () => {
    expect(() => sessionMemoryFactSchema.parse({ ...fact, text: '' })).toThrow()
  })
})

describe('agent session memory schema', () => {
  it('round-trips a complete memory checkpoint', () => {
    expect(agentSessionMemorySchema.parse(memory)).toEqual(memory)
  })

  it('rejects more than 100 facts', () => {
    expect(() =>
      agentSessionMemorySchema.parse({
        ...memory,
        facts: Array.from({ length: 101 }, () => fact)
      })
    ).toThrow()
  })

  it('requires a sha256 source hash', () => {
    expect(() => agentSessionMemorySchema.parse({ ...memory, sourceHash: 'abc' })).toThrow()
  })

  it('retains unresolved questions and the next step', () => {
    expect(agentSessionMemorySchema.parse(memory)).toMatchObject({
      openQuestions: ['是否需要同时调整眼白？'],
      nextStep: '等待用户确认选区。'
    })
  })
})

describe('agent session summary output schema', () => {
  it('accepts a structured summary', () => {
    expect(
      agentSessionSummaryOutputSchema.parse({
        schemaVersion: 'agent-session-summary/1',
        summary: '已经完成眼睛高光修改，眉毛保持不变。',
        openQuestions: [],
        nextStep: null
      })
    ).toMatchObject({ schemaVersion: 'agent-session-summary/1' })
  })

  it('rejects an empty summary', () => {
    expect(() =>
      agentSessionSummaryOutputSchema.parse({
        schemaVersion: 'agent-session-summary/1',
        summary: '',
        openQuestions: [],
        nextStep: null
      })
    ).toThrow()
  })
})
