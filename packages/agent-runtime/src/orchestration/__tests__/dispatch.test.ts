import { describe, expect, it } from 'vitest'
import { checkDispatch, type DispatchState, type WorkflowDefinition } from '../dispatch'

const workflow: WorkflowDefinition = {
  name: 'test.workflow',
  nodeQuotas: { agent: 4, tool: 2, sandbox: 1, validator: 2, join: 1, approval: 1, external_agent: 0 },
  maxDepth: 2,
  maxNodes: 8,
  maxConcurrentReadOnly: 3
}

const workflowOmittingExternalAgent: WorkflowDefinition = {
  ...workflow,
  nodeQuotas: { agent: 4, tool: 2, sandbox: 1, validator: 2, join: 1, approval: 1 }
}

function state(overrides: Partial<DispatchState> = {}): DispatchState {
  return {
    dispatched: {},
    dispatchedByDefinition: {},
    activeByDefinition: {},
    completedByDefinition: {},
    depth: 0,
    activeReadOnly: 0,
    activeWrite: 0,
    duplicateAnalysisResults: 0,
    ...overrides
  }
}

describe('checkDispatch', () => {
  it('allows a read-only analysis agent within quota', () => {
    expect(checkDispatch(workflow, { type: 'agent', writesCandidate: false }, state())).toEqual({ ok: true })
  })

  it('rejects an undeclared node type', () => {
    expect(checkDispatch(workflow, { type: 'external_agent', writesCandidate: false }, state())).toEqual({
      ok: false,
      code: 'AGENT_DISPATCH_NODE_NOT_ALLOWED'
    })
  })

  it('rejects dispatches beyond a type quota', () => {
    expect(
      checkDispatch(
        workflow,
        { type: 'sandbox', writesCandidate: true },
        state({ dispatched: { sandbox: 1 } })
      )
    ).toEqual({ ok: false, code: 'AGENT_DISPATCH_QUOTA_EXCEEDED' })
  })

  it('rejects an agent dispatch beyond the agent quota', () => {
    expect(
      checkDispatch(workflow, { type: 'agent', writesCandidate: false }, state({ dispatched: { agent: 7 } }))
    ).toEqual({
      ok: false,
      code: 'AGENT_DISPATCH_QUOTA_EXCEEDED'
    })
  })

  it('rejects exceeding maxDepth', () => {
    expect(checkDispatch(workflow, { type: 'agent', writesCandidate: false }, state({ depth: 2 }))).toEqual({
      ok: false,
      code: 'AGENT_DISPATCH_DEPTH_EXCEEDED'
    })
  })

  it('rejects concurrent read-only overflow', () => {
    expect(
      checkDispatch(workflow, { type: 'agent', writesCandidate: false }, state({ activeReadOnly: 3 }))
    ).toEqual({ ok: false, code: 'AGENT_DISPATCH_CONCURRENCY_EXCEEDED' })
  })

  it('rejects a concurrent write node', () => {
    expect(
      checkDispatch(workflow, { type: 'tool', writesCandidate: true }, state({ activeWrite: 1 }))
    ).toEqual({ ok: false, code: 'AGENT_DISPATCH_CONCURRENCY_EXCEEDED' })
  })

  it('allows a write node when no write is active', () => {
    expect(checkDispatch(workflow, { type: 'tool', writesCandidate: true }, state())).toEqual({ ok: true })
  })

  it('rejects further analysis after two evidence-free child results', () => {
    expect(
      checkDispatch(
        workflow,
        { type: 'agent', writesCandidate: false },
        state({ duplicateAnalysisResults: 2 })
      )
    ).toEqual({ ok: false, code: 'AGENT_DISPATCH_REDUNDANT' })
  })

  it('still allows the editor after evidence-free analysis', () => {
    expect(
      checkDispatch(workflow, { type: 'tool', writesCandidate: true }, state({ duplicateAnalysisResults: 2 }))
    ).toEqual({ ok: true })
  })

  it('rejects a dispatch that reaches maxNodes across types', () => {
    expect(
      checkDispatch(
        workflow,
        { type: 'agent', writesCandidate: false },
        state({ dispatched: { agent: 3, tool: 2, sandbox: 1, validator: 2 } })
      )
    ).toEqual({ ok: false, code: 'AGENT_DISPATCH_QUOTA_EXCEEDED' })
  })

  it('allows a dispatch while total nodes stay below maxNodes', () => {
    expect(
      checkDispatch(
        workflow,
        { type: 'agent', writesCandidate: false },
        state({ dispatched: { agent: 3, tool: 2, sandbox: 1, validator: 1 } })
      )
    ).toEqual({ ok: true })
  })

  it('prefers the maxNodes guard over depth, concurrency and redundancy', () => {
    expect(
      checkDispatch(
        workflow,
        { type: 'agent', writesCandidate: false },
        state({
          dispatched: { agent: 3, tool: 2, sandbox: 1, validator: 2 },
          depth: 2,
          activeReadOnly: 3,
          duplicateAnalysisResults: 2
        })
      )
    ).toEqual({ ok: false, code: 'AGENT_DISPATCH_QUOTA_EXCEEDED' })
  })

  it('prefers node-type rejection over depth and concurrency violations', () => {
    expect(
      checkDispatch(
        workflow,
        { type: 'external_agent', writesCandidate: true },
        state({ depth: 2, activeWrite: 1 })
      )
    ).toEqual({ ok: false, code: 'AGENT_DISPATCH_NODE_NOT_ALLOWED' })
  })

  it('prefers depth rejection over concurrency and redundancy violations', () => {
    expect(
      checkDispatch(
        workflow,
        { type: 'agent', writesCandidate: false },
        state({ depth: 2, activeReadOnly: 3, duplicateAnalysisResults: 2 })
      )
    ).toEqual({ ok: false, code: 'AGENT_DISPATCH_DEPTH_EXCEEDED' })
  })

  it('prefers quota rejection over depth violations', () => {
    expect(
      checkDispatch(
        workflow,
        { type: 'sandbox', writesCandidate: true },
        state({ dispatched: { sandbox: 1 }, depth: 2 })
      )
    ).toEqual({ ok: false, code: 'AGENT_DISPATCH_QUOTA_EXCEEDED' })
  })

  it('prefers concurrency rejection over redundancy', () => {
    expect(
      checkDispatch(
        workflow,
        { type: 'agent', writesCandidate: false },
        state({ activeReadOnly: 3, duplicateAnalysisResults: 2 })
      )
    ).toEqual({ ok: false, code: 'AGENT_DISPATCH_CONCURRENCY_EXCEEDED' })
  })

  it('rejects a node type absent from nodeQuotas', () => {
    expect(
      checkDispatch(
        workflowOmittingExternalAgent,
        { type: 'external_agent', writesCandidate: false },
        state()
      )
    ).toEqual({ ok: false, code: 'AGENT_DISPATCH_NODE_NOT_ALLOWED' })
  })

  it('allows the maximum permitted depth', () => {
    expect(checkDispatch(workflow, { type: 'agent', writesCandidate: false }, state({ depth: 1 }))).toEqual({
      ok: true
    })
  })

  it('allows read-only concurrency just below the cap', () => {
    expect(
      checkDispatch(workflow, { type: 'agent', writesCandidate: false }, state({ activeReadOnly: 2 }))
    ).toEqual({ ok: true })
  })

  it('allows depth and read-only concurrency at their boundary together', () => {
    expect(
      checkDispatch(
        workflow,
        { type: 'agent', writesCandidate: false },
        state({ depth: 1, activeReadOnly: 2 })
      )
    ).toEqual({ ok: true })
  })

  describe('declared stages', () => {
    const staged: WorkflowDefinition = {
      ...workflow,
      stages: [
        { definitionId: 'analyze', minCount: 2, maxCount: 3 },
        { definitionId: 'script', minCount: 1, maxCount: 1 },
        { definitionId: 'verify', minCount: 1, maxCount: 2 }
      ]
    }

    it('rejects dispatches from definitions outside the stages', () => {
      expect(
        checkDispatch(staged, { type: 'agent', writesCandidate: false, definitionId: 'other' }, state())
      ).toEqual({ ok: false, code: 'AGENT_DISPATCH_STAGE_NOT_ALLOWED' })
    })

    it('requires every earlier stage to complete its minimum', () => {
      expect(
        checkDispatch(
          staged,
          { type: 'agent', writesCandidate: true, definitionId: 'script' },
          state({ dispatchedByDefinition: { analyze: 1 }, completedByDefinition: { analyze: 1 } })
        )
      ).toEqual({ ok: false, code: 'AGENT_DISPATCH_STAGE_ORDER' })
      expect(
        checkDispatch(
          staged,
          { type: 'agent', writesCandidate: true, definitionId: 'script' },
          state({ dispatchedByDefinition: { analyze: 2 }, completedByDefinition: { analyze: 1 } })
        )
      ).toEqual({ ok: false, code: 'AGENT_DISPATCH_STAGE_ORDER' })
    })

    it('allows the next stage after earlier minima and enforces its own maximum', () => {
      expect(
        checkDispatch(
          staged,
          { type: 'agent', writesCandidate: true, definitionId: 'script' },
          state({ dispatchedByDefinition: { analyze: 2 }, completedByDefinition: { analyze: 2 } })
        )
      ).toEqual({ ok: true })
      expect(
        checkDispatch(
          staged,
          { type: 'agent', writesCandidate: true, definitionId: 'script' },
          state({
            dispatchedByDefinition: { analyze: 2, script: 1 },
            completedByDefinition: { analyze: 2 }
          })
        )
      ).toEqual({ ok: false, code: 'AGENT_DISPATCH_QUOTA_EXCEEDED' })
    })
  })
})

describe('dispatch stage waiting signal', () => {
  const staged: WorkflowDefinition = {
    ...workflow,
    stages: [
      { definitionId: 'analyze', minCount: 2, maxCount: 3 },
      { definitionId: 'script', minCount: 1, maxCount: 1 }
    ]
  }

  it('asks the caller to wait when an earlier stage has active child runs', () => {
    expect(
      checkDispatch(
        staged,
        { type: 'agent', writesCandidate: true, definitionId: 'script' },
        state({
          dispatchedByDefinition: { analyze: 2 },
          activeByDefinition: { analyze: 1 },
          completedByDefinition: { analyze: 1 }
        })
      )
    ).toEqual({
      ok: false,
      code: 'AGENT_DISPATCH_STAGE_ORDER',
      waitForDefinitionIds: ['analyze']
    })
  })
})
