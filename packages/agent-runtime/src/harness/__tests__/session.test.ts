import { describe, expect, it } from 'vitest'
import type { AgentDefinition } from '../../agent/definitions'
import type { AgentRunRecord } from '../../ports/store'
import { isReplayableModelRun, isSessionPrefixRun } from '../session'

function runOf(overrides: Partial<AgentRunRecord> = {}): AgentRunRecord {
  return {
    id: 'arun_prior',
    sessionId: 'asess_1',
    parentRunId: null,
    parentSessionId: null,
    causedByRunId: null,
    depth: 0,
    definitionId: 'test.model',
    definitionVersion: '1.0.0',
    scope: { kind: 'test', id: 't1' },
    status: 'completed',
    inputHash: 'a'.repeat(64),
    context: {},
    baseHashes: {},
    provider: { connectionId: 'conn_1', modelId: 'm' },
    output: null,
    errorCode: null,
    createdAt: 1000,
    finishedAt: 1500,
    ...overrides
  }
}

const current = runOf({ id: 'arun_current', status: 'running', createdAt: 2000, finishedAt: null })

describe('isSessionPrefixRun', () => {
  it('includes runs completed no later than the current run was created', () => {
    expect(isSessionPrefixRun(runOf({ finishedAt: 2000 }), current)).toBe(true)
    expect(isSessionPrefixRun(runOf({ finishedAt: 1500 }), current)).toBe(true)
  })

  it('keeps excluding a run that completes after the current run was created', () => {
    const prior = runOf({ status: 'running', finishedAt: null, createdAt: 1000 })
    // 当前 run 开始前它仍未完成，因此不进入前缀。
    expect(isSessionPrefixRun(prior, current)).toBe(false)
    // 之后它完成了，但完成时间晚于当前 run 的创建时间：恢复时前缀仍不得改变。
    const lateCompletion = { ...prior, status: 'completed' as const, finishedAt: 3000 }
    expect(isSessionPrefixRun(lateCompletion, current)).toBe(false)
  })

  it('rejects the current run, child runs, and unfinished or failed runs', () => {
    expect(isSessionPrefixRun(current, current)).toBe(false)
    expect(isSessionPrefixRun(runOf({ depth: 1 }), current)).toBe(false)
    expect(isSessionPrefixRun(runOf({ finishedAt: null }), current)).toBe(false)
    expect(isSessionPrefixRun(runOf({ status: 'failed' }), current)).toBe(false)
    expect(isSessionPrefixRun(runOf({ status: 'cancelled' }), current)).toBe(false)
  })
})

describe('isReplayableModelRun', () => {
  const definitions = new Map<string, AgentDefinition>([
    ['test.model@1.0.0', { kind: 'single' } as unknown as AgentDefinition],
    ['test.workflow@1.0.0', { kind: 'workflow' } as unknown as AgentDefinition]
  ])
  const define = (id: string, version: string): AgentDefinition | null =>
    definitions.get(`${id}@${version}`) ?? null

  it('accepts model definitions and excludes workflows or unknown definitions', () => {
    expect(isReplayableModelRun(runOf(), define)).toBe(true)
    expect(
      isReplayableModelRun(runOf({ definitionId: 'test.workflow', definitionVersion: '1.0.0' }), define)
    ).toBe(false)
    expect(
      isReplayableModelRun(runOf({ definitionId: 'test.missing', definitionVersion: '1.0.0' }), define)
    ).toBe(false)
  })
})
