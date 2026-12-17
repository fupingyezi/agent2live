import { describe, expect, it } from 'vitest'
import {
  createLive2DRigDocumentState,
  hashCanonical,
  live2dRigAgentProposalSchema
} from '@agent2live/contracts'
import type { PipelineAgentRequest, PipelineChildResult, PipelineContext } from '@agent2live/agent-runtime'
import { live2dRigOptimizeDefinition } from '../agent-definitions'
import { createPsd2LiveRigPreview } from '../preview-adapter'

function childResultOf(
  slotId: string,
  request: PipelineAgentRequest,
  status: PipelineChildResult['status'],
  payload?: unknown
): PipelineChildResult {
  return {
    slotId,
    childRunId: `run_${slotId}`,
    definitionId: request.definitionId,
    definitionVersion: request.definitionVersion,
    status,
    result:
      status === 'completed'
        ? {
            resultSchema: `${request.definitionId}/1`,
            resultHash: hashCanonical(payload),
            payload
          }
        : null,
    errorCode: status === 'completed' ? null : 'CHILD_FAILED'
  }
}

function pipelineContextOf(
  snapshot: unknown,
  responses: (slotId: string, request: PipelineAgentRequest) => PipelineChildResult
): {
  ctx: PipelineContext
  calls: Array<{ stageId: string; slotId: string; request: PipelineAgentRequest }>
} {
  const calls: Array<{ stageId: string; slotId: string; request: PipelineAgentRequest }> = []
  let stageId = ''
  const ctx: PipelineContext = {
    runId: 'arun_rig',
    snapshot,
    input: {},
    signal: new AbortController().signal,
    degradedBy: [],
    async stage(stage, execute) {
      stageId = stage
      return execute()
    },
    async runAgent<T = unknown>(slotId: string, request: PipelineAgentRequest) {
      calls.push({ stageId, slotId, request })
      return responses(slotId, request) as PipelineChildResult<T>
    }
  }
  return { ctx, calls }
}

function rigSnapshot(): Record<string, unknown> {
  const state = createLive2DRigDocumentState()
  return {
    projectVersionId: 'ver_1',
    documentId: 'doc_rig',
    documentKind: 'rig',
    intent: '调整眨眼',
    targetPartIds: ['part_eyes'],
    baseRowVersion: 2,
    baseContentHash: 'b'.repeat(64),
    documents: { rig: { state }, layers: { state: null } }
  }
}

const operations = [{ type: 'set_parameter', parameterId: 'p_eye', min: -1, max: 1, defaultValue: 0 }]

function analysisPayload(): Record<string, unknown> {
  return {
    schemaVersion: 'live2d-rig-analysis/1',
    findings: [{ category: 'rig', detail: '参数范围可核对', confidence: 0.8 }],
    summary: '分析完成'
  }
}

function editPayload(ops: unknown[]): Record<string, unknown> {
  return {
    schemaVersion: 'live2d-rig-edit/1',
    operations: ops,
    previewAssetIds: ['asset_rig_before', 'asset_rig_after'],
    summary: '编辑完成'
  }
}

function verificationPayload(passed = true): Record<string, unknown> {
  return {
    schemaVersion: 'live2d-rig-verification/1',
    passed,
    checks: [{ id: 'preview.rendered', status: 'pass', message: '通过' }],
    previewAssetIds: ['asset_rig_before', 'asset_rig_after'],
    summary: passed ? '验证通过' : '验证未通过'
  }
}

describe('live2d rig pipeline definition', () => {
  it('declares a pipeline with fixed child references and budgets', () => {
    expect(live2dRigOptimizeDefinition).toMatchObject({
      kind: 'pipeline',
      outputSchema: live2dRigAgentProposalSchema,
      limits: { maxWallTimeMs: 900_000, tokenBudget: 500_000 },
      allowedChildren: [
        { definitionId: 'live2d.rig.analyze', definitionVersion: '2.0.0' },
        { definitionId: 'live2d.rig.edit', definitionVersion: '2.0.0' },
        { definitionId: 'live2d.rig.verify', definitionVersion: '2.0.0' }
      ]
    })
    expect('orchestration' in live2dRigOptimizeDefinition).toBe(false)
    expect('allowedTools' in live2dRigOptimizeDefinition).toBe(false)
  })
})

describe('live2d rig pipeline execution', () => {
  it('runs analyze, edit and verify stages and derives a validated proposal', async () => {
    const { ctx, calls } = pipelineContextOf(rigSnapshot(), (slotId, request) => {
      if (slotId.startsWith('analyze.')) return childResultOf(slotId, request, 'completed', analysisPayload())
      if (slotId === 'edit.author')
        return childResultOf(slotId, request, 'completed', editPayload(operations))
      return childResultOf(slotId, request, 'completed', verificationPayload())
    })

    const output = live2dRigAgentProposalSchema.parse(await live2dRigOptimizeDefinition.pipeline(ctx))

    expect(calls.map((call) => `${call.stageId}:${call.slotId}`)).toEqual([
      'analyze:analyze.rig',
      'analyze:analyze.layers',
      'edit:edit.author',
      'verify:verify.structure',
      'verify:verify.visual'
    ])
    expect(calls[2]?.request.task).toContain('分析完成')
    expect(calls[3]?.request.context).toMatchObject({ operations })
    expect(output.intent).toBe('调整眨眼')
    expect(output.operations).toEqual(operations)
    expect(output.evidence.previewAssetIds).toEqual(['asset_rig_before', 'asset_rig_after'])
    expect(output.evidence.binderEvidence).toMatchObject({ needsRebind: true })
  })

  it('fails the pipeline when a verifier does not pass', async () => {
    const { ctx } = pipelineContextOf(rigSnapshot(), (slotId, request) => {
      if (slotId.startsWith('analyze.')) return childResultOf(slotId, request, 'completed', analysisPayload())
      if (slotId === 'edit.author')
        return childResultOf(slotId, request, 'completed', editPayload(operations))
      return childResultOf(slotId, request, 'completed', verificationPayload(slotId === 'verify.structure'))
    })

    await expect(live2dRigOptimizeDefinition.pipeline(ctx)).rejects.toMatchObject({
      code: 'AGENT_PIPELINE_FAILED'
    })
  })

  it('skips verification when edit returns an empty operation list', async () => {
    const { ctx, calls } = pipelineContextOf(rigSnapshot(), (slotId, request) => {
      if (slotId.startsWith('analyze.')) return childResultOf(slotId, request, 'completed', analysisPayload())
      if (slotId === 'edit.author') return childResultOf(slotId, request, 'completed', editPayload([]))
      return childResultOf(slotId, request, 'completed', verificationPayload())
    })

    const output = live2dRigAgentProposalSchema.parse(await live2dRigOptimizeDefinition.pipeline(ctx))

    expect(calls.some((call) => call.slotId.startsWith('verify.'))).toBe(false)
    expect(output.operations).toEqual([])
    expect(output.evidence.summary).toContain('未生成可应用改动')
  })

  it('reports the production PSD2Live preview capability as unavailable', async () => {
    const adapter = createPsd2LiveRigPreview({
      documents: { listVersionDocuments: () => [] },
      psdAssets: { get: () => ({ sha256: '0'.repeat(64) }) },
      blobs: { openRead: () => new ReadableStream() },
      assets: { ingestGenerated: async () => ({ asset: { id: 'unused' } }) },
      workers: {
        ensure: async () => {
          throw new Error('unused')
        }
      },
      workRoot: '/tmp/unused'
    } as never)
    await expect(adapter.availability?.()).resolves.toEqual({
      available: false,
      reason: 'preview_unsupported'
    })
  })
})
