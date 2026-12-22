import { describe, expect, it } from 'vitest'
import { SUITABILITY_CHECK_IDS, visionObservationSchema, type VisionObservation } from '@agent2live/contracts'
import { validateAgentDefinition, type AgentRunRecord } from '@agent2live/agent-runtime'
import {
  LIVE2D_PREPARATION_AUDIT_MODEL_ID,
  LIVE2D_PREPARATION_AUDIT_PROPOSAL_SCHEMA,
  LIVE2D_PREPARATION_DEFINITION_VERSION,
  live2dPreparationAuditModelDefinition
} from '../../../src/domains/live2d/preparation/agent-definitions'
import {
  IMAGE_GENERATE_TOOL_ID,
  IMAGE_INSPECT_TOOL_ID,
  IMAGE_OBSERVE_TOOL_ID
} from '../../../src/domains/live2d/preparation/agent-tools'
import { AppError } from '../../../src/platform/errors'
import { parseVisionProposal, visionInputFromAgentRun } from '../../../src/domains/live2d/preparation/merge'

const HASH = 'a'.repeat(64)

const RUN_ID = 'arun_vision_audit'

const PROVIDER = { connectionId: 'conn_vision', modelId: 'model_vision' }

function observation(): VisionObservation {
  return {
    schemaVersion: 'live2d-vision-observation/1',
    checks: [
      { id: 'pose.occlusion', status: 'pass', message: '四肢外轮廓完整', confidence: 0.92 },
      { id: 'text.presence', status: 'pass', message: '画面没有文字', confidence: 0.95 }
    ],
    identityAnchors: ['银色短发', '红色围巾'],
    summary: '主体完整，可以直接进入分层准备。'
  }
}

function proposalOutput(payload: unknown = observation()): unknown {
  return {
    kind: 'proposal',
    proposalSchema: LIVE2D_PREPARATION_AUDIT_PROPOSAL_SCHEMA,
    proposalHash: HASH,
    payload
  }
}

function runRecord(overrides: Partial<AgentRunRecord> = {}): AgentRunRecord {
  return {
    id: RUN_ID,
    sessionId: 'asess_vision_audit',
    parentRunId: null,
    parentSessionId: null,
    causedByRunId: null,
    depth: 0,
    definitionId: LIVE2D_PREPARATION_AUDIT_MODEL_ID,
    definitionVersion: LIVE2D_PREPARATION_DEFINITION_VERSION,
    scope: { kind: 'live2dDocument', id: 'l2ddoc_preparation' },
    status: 'completed',
    inputHash: HASH,
    context: {},
    baseHashes: { live2dDocument: HASH },
    provider: PROVIDER,
    output: proposalOutput() as AgentRunRecord['output'],
    errorCode: null,
    createdAt: 1,
    finishedAt: 2,
    ...overrides
  }
}

function appErrorOf(act: () => unknown): AppError {
  try {
    act()
  } catch (error) {
    if (error instanceof AppError) return error
    throw error
  }
  throw new Error('expected an AppError')
}

describe('parseVisionProposal', () => {
  it('accepts a proposal output carrying a valid vision observation', () => {
    expect(parseVisionProposal({ output: proposalOutput(), agentRunId: RUN_ID })).toEqual(observation())
  })

  it('rejects missing and non-proposal outputs without accepting messages or child results', () => {
    const outputs: unknown[] = [
      null,
      undefined,
      { kind: 'message', text: '视觉检查完成' },
      {
        kind: 'child_result',
        resultSchema: 'live2d-vision-observation/1',
        resultHash: HASH,
        payload: observation()
      },
      {
        kind: 'proposal',
        proposalSchema: 'live2d-preparation-audit/2',
        proposalHash: HASH,
        payload: observation()
      },
      { ...(proposalOutput() as Record<string, unknown>), proposalSchema: LIVE2D_PREPARATION_AUDIT_MODEL_ID }
    ]
    for (const output of outputs) {
      const error = appErrorOf(() => parseVisionProposal({ output, agentRunId: RUN_ID }))
      expect(error.code).toBe('LIVE2D_AUDIT_INVALID_OUTPUT')
      expect(error.details).toMatchObject({ agentRunId: RUN_ID })
      expect(String(error.details.reason).length).toBeLessThanOrEqual(200)
    }
  })

  it('rejects proposals whose payload fails the observation schema', () => {
    const payloads: unknown[] = [
      {},
      { schemaVersion: 'live2d-vision-observation/2', checks: [] },
      {
        ...observation(),
        checks: [{ id: 'pose.occlusion', status: 'pass', message: '缺失置信度' }]
      },
      {
        ...observation(),
        checks: [{ id: 'not.a.check', status: 'pass', message: '未知检查', confidence: 0.5 }]
      },
      { ...observation(), identityAnchors: ['锚点', 42] }
    ]
    for (const payload of payloads) {
      const error = appErrorOf(() =>
        parseVisionProposal({ output: proposalOutput(payload), agentRunId: RUN_ID })
      )
      expect(error.code).toBe('LIVE2D_AUDIT_INVALID_OUTPUT')
      expect(error.details).toMatchObject({ agentRunId: RUN_ID })
      expect(String(error.details.reason).length).toBeLessThanOrEqual(200)
    }
  })

  it('rejects duplicate check ids instead of keeping the first result', () => {
    const duplicate = {
      ...observation(),
      checks: [
        { id: 'pose.occlusion', status: 'pass', message: '第一次观察', confidence: 0.8 },
        { id: 'pose.occlusion', status: 'blocker', message: '第二次观察', confidence: 0.9 }
      ]
    }
    const error = appErrorOf(() =>
      parseVisionProposal({ output: proposalOutput(duplicate), agentRunId: RUN_ID })
    )
    expect(error.code).toBe('LIVE2D_AUDIT_INVALID_OUTPUT')
    expect(error.details).toMatchObject({ agentRunId: RUN_ID })
    expect(String(error.details.reason)).toContain('duplicate')
  })
})

describe('visionInputFromAgentRun', () => {
  it('returns the parsed observation together with the run id and provider', () => {
    expect(visionInputFromAgentRun(runRecord(), RUN_ID)).toEqual({
      observation: observation(),
      agentRunId: RUN_ID,
      provider: PROVIDER
    })
  })

  it('reports a missing run as a missing resource', () => {
    const error = appErrorOf(() => visionInputFromAgentRun(null, RUN_ID))
    expect(error.code).toBe('RESOURCE_NOT_FOUND')
    expect(error.details).toMatchObject({ resource: 'agentRun' })
  })

  it('rejects a run fetched under a different id', () => {
    const error = appErrorOf(() => visionInputFromAgentRun(runRecord(), 'arun_other'))
    expect(error.code).toBe('RESOURCE_NOT_FOUND')
  })

  it('rejects runs that did not complete', () => {
    for (const status of [
      'queued',
      'running',
      'waiting_approval',
      'failed',
      'cancelled',
      'unknown_outcome'
    ] as const) {
      const error = appErrorOf(() => visionInputFromAgentRun(runRecord({ status }), RUN_ID))
      expect(error.code).toBe('LIVE2D_AUDIT_INVALID_OUTPUT')
      expect(error.details).toMatchObject({ agentRunId: RUN_ID })
      expect(String(error.details.reason)).toContain(status)
    }
  })

  it('rejects runs from another definition or definition version', () => {
    const wrongDefinition = appErrorOf(() =>
      visionInputFromAgentRun(runRecord({ definitionId: 'live2d.preparation.plan' }), RUN_ID)
    )
    expect(wrongDefinition.code).toBe('LIVE2D_AUDIT_INVALID_OUTPUT')

    const wrongVersion = appErrorOf(() =>
      visionInputFromAgentRun(runRecord({ definitionVersion: '1.0.1' }), RUN_ID)
    )
    expect(wrongVersion.code).toBe('LIVE2D_AUDIT_INVALID_OUTPUT')
  })

  it('rejects a completed run whose output is not a valid proposal', () => {
    const error = appErrorOf(() =>
      visionInputFromAgentRun(runRecord({ output: { kind: 'message', text: '完成' } }), RUN_ID)
    )
    expect(error.code).toBe('LIVE2D_AUDIT_INVALID_OUTPUT')
  })
})

describe('vision audit runtime ownership', () => {
  it('keeps the audit model limited to inspect and fixed crop observation', () => {
    const definition = live2dPreparationAuditModelDefinition
    expect(definition.allowedTools).toEqual([
      IMAGE_INSPECT_TOOL_ID,
      IMAGE_OBSERVE_TOOL_ID,
      'artifact.read',
      'web.search',
      'web.fetch'
    ])
    expect(definition.allowedTools).not.toContain(IMAGE_GENERATE_TOOL_ID)
    expect(definition.outputSchema).toBe(visionObservationSchema)
    expect(definition.proposalSchema).toBe(LIVE2D_PREPARATION_AUDIT_PROPOSAL_SCHEMA)
    expect(definition.limits).toEqual({})
    expect(validateAgentDefinition(definition)).toEqual([])
  })

  it('documents the single subject image and fixed check ids in the system prompt', () => {
    const prompt = live2dPreparationAuditModelDefinition.systemPrompt
    expect(prompt).toContain('single supplied subject image')
    expect(prompt).toContain('image.observe')
    expect(prompt).toContain('head, hands and feet')
    for (const id of SUITABILITY_CHECK_IDS) expect(prompt).toContain(id)
  })
})
