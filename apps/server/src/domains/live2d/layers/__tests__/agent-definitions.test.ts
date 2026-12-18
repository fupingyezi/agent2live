import { describe, expect, it } from 'vitest'
import { hashCanonical, live2dLayerAgentProposalSchema } from '@agent2live/contracts'
import type { PipelineChildResult, PipelineContext, PipelineAgentRequest } from '@agent2live/agent-runtime'
import {
  LIVE2D_LAYERS_AGENT_DEFINITION_VERSION,
  live2dLayerAnalyzeDefinition,
  live2dLayerOptimizeDefinition,
  live2dLayerScriptDefinition,
  live2dLayerVerifyDefinition
} from '../agent-definitions'

interface RecordedCall {
  stageId: string
  slotId: string
  request: PipelineAgentRequest
}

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
  responses: (slotId: string, request: PipelineAgentRequest) => PipelineChildResult,
  validate: (input: {
    operations: unknown
    previewAssetIds: unknown
  }) => Promise<{ ok: true } | { ok: false; reason: string }> = async () => ({ ok: true })
): { ctx: PipelineContext; calls: RecordedCall[] } {
  const calls: RecordedCall[] = []
  let stageId = ''
  const ctx: PipelineContext = {
    runId: 'arun_layers',
    snapshot,
    input: {},
    signal: new AbortController().signal,
    host: { layerValidate: validate },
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

function layerSnapshot(): Record<string, unknown> {
  return {
    projectVersionId: 'ver_1',
    documentId: 'doc_layers',
    documentKind: 'layers',
    intent: '修正边缘',
    selectionMaskAssetId: null,
    selectionLayerId: null,
    targetLayerIds: ['l_face'],
    baseRowVersion: 2,
    baseContentHash: 'a'.repeat(64)
  }
}

function analysisPayload(): Record<string, unknown> {
  return {
    schemaVersion: 'live2d-layer-analysis/2',
    findings: [{ category: 'visual', detail: '边界可核对', confidence: 0.8 }],
    occlusions: [
      {
        targetLayerId: 'l_face',
        referenceLayerId: 'l_body',
        relation: 'target_front_of_reference',
        frontRegion: 'overlap',
        missingPixels: 'none',
        confidence: 0.9,
        evidence: '沿 l_body 轮廓切'
      }
    ],
    summary: '分析完成'
  }
}

function scriptPayload(operations: unknown[]): Record<string, unknown> {
  return {
    schemaVersion: 'live2d-layer-script/3',
    operations,
    previewAssetIds: ['asset_before', 'asset_after'],
    summary: '脚本完成'
  }
}

function verificationPayload(passed = true): Record<string, unknown> {
  return {
    schemaVersion: 'live2d-layer-verification/1',
    passed,
    checks: [{ id: 'operations.valid', status: 'pass', message: '通过' }],
    visualDelta: { changedAreaRatio: 0.01, edgesContinuous: true, observed: '边界连续' },
    summary: passed ? '验证通过' : '验证未通过'
  }
}

describe('live2d layer pipeline definition', () => {
  it('declares a pipeline with explicit child references and budgets', () => {
    expect(live2dLayerOptimizeDefinition).toMatchObject({
      kind: 'pipeline',
      outputSchema: live2dLayerAgentProposalSchema,
      limits: { tokenBudget: 500_000 },
      allowedChildren: [
        { definitionId: 'live2d.layers.analyze', definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION },
        { definitionId: 'live2d.layers.script', definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION },
        { definitionId: 'live2d.layers.verify', definitionVersion: LIVE2D_LAYERS_AGENT_DEFINITION_VERSION }
      ]
    })
    expect('orchestration' in live2dLayerOptimizeDefinition).toBe(false)
    expect('allowedTools' in live2dLayerOptimizeDefinition).toBe(false)
    expect(live2dLayerScriptDefinition.kind).toBe('child')
    expect(live2dLayerScriptDefinition.limits.maxOutputTokens).toBe(32_768)
    expect(live2dLayerAnalyzeDefinition.limits.maxOutputTokens).toBe(32_768)
    expect(live2dLayerVerifyDefinition.limits.maxOutputTokens).toBe(32_768)
    expect(live2dLayerAnalyzeDefinition.limits).not.toHaveProperty('contextBudgetTokens')
    expect(live2dLayerScriptDefinition.limits).not.toHaveProperty('contextBudgetTokens')
    expect(live2dLayerVerifyDefinition.limits).not.toHaveProperty('contextBudgetTokens')
  })

  it('runs analyze, script and verify stages with fixed slots and passes combined analysis notes to later stages', async () => {
    const operations = [{ type: 'rename_layer', layerId: 'l_face', name: 'AI 优化图层' }]
    const { ctx, calls } = pipelineContextOf(layerSnapshot(), (slotId, request) => {
      if (slotId === 'analyze.inspect') {
        return childResultOf(slotId, request, 'completed', analysisPayload())
      }
      if (slotId === 'script.author') {
        return childResultOf(slotId, request, 'completed', scriptPayload(operations))
      }
      return childResultOf(slotId, request, 'completed', verificationPayload())
    })

    const output = live2dLayerAgentProposalSchema.parse(await live2dLayerOptimizeDefinition.pipeline(ctx))

    expect(calls.map((call) => `${call.stageId}:${call.slotId}`)).toEqual([
      'analyze:analyze.inspect',
      'script:script.author',
      'verify:verify.visual',
      'verify:verify.semantic'
    ])
    expect(calls[0]?.request.context).toMatchObject({
      projectVersionId: 'ver_1',
      documentId: 'doc_layers',
      documentKind: 'layers',
      intent: '修正边缘',
      targetLayerIds: ['l_face'],
      baseRowVersion: 2,
      baseContentHash: 'a'.repeat(64)
    })
    expect(calls[1]?.request.task).toContain('分析完成')
    expect(calls[1]?.request.task).toContain('沿 l_body 轮廓切')
    expect(calls[2]?.request.context).toMatchObject({ operations })
    expect(calls[3]?.request.context).toMatchObject({ operations })
    expect(calls[2]?.request.task).toContain('分析完成')
    expect(calls[2]?.request.task).toContain('沿 l_body 轮廓切')
    expect(calls[3]?.request.task).toContain('分析完成')
    expect(calls[3]?.request.task).toContain('沿 l_body 轮廓切')
    expect(output).toEqual({
      intent: '修正边缘',
      operations,
      evidence: {
        summary: expect.stringContaining('通过验证'),
        previewAssetIds: ['asset_before', 'asset_after']
      }
    })
  })
})

describe('live2d layer pipeline blocked outcomes', () => {
  it('skips verification and returns a blocked proposal when script operations are empty', async () => {
    const { ctx, calls } = pipelineContextOf(layerSnapshot(), (slotId, request) => {
      if (slotId === 'analyze.inspect') {
        return childResultOf(slotId, request, 'completed', analysisPayload())
      }
      if (slotId === 'script.author') {
        return childResultOf(slotId, request, 'completed', scriptPayload([]))
      }
      return childResultOf(slotId, request, 'completed', verificationPayload())
    })

    const output = live2dLayerAgentProposalSchema.parse(await live2dLayerOptimizeDefinition.pipeline(ctx))

    expect(calls.some((call) => call.slotId.startsWith('verify.'))).toBe(false)
    expect(output.operations).toEqual([])
    expect(output.evidence.summary).toContain('未生成可应用改动')
    expect(output.evidence.previewAssetIds).toEqual([])
  })

  it('returns a blocked proposal when a verifier fails its predicate', async () => {
    const operations = [{ type: 'rename_layer', layerId: 'l_face', name: 'AI 优化图层' }]
    const { ctx } = pipelineContextOf(layerSnapshot(), (slotId, request) => {
      if (slotId === 'analyze.inspect') {
        return childResultOf(slotId, request, 'completed', analysisPayload())
      }
      if (slotId === 'script.author') {
        return childResultOf(slotId, request, 'completed', scriptPayload(operations))
      }
      return childResultOf(slotId, request, 'completed', verificationPayload(slotId === 'verify.visual'))
    })

    const output = live2dLayerAgentProposalSchema.parse(await live2dLayerOptimizeDefinition.pipeline(ctx))

    expect(output.operations).toEqual([])
    expect(output.evidence.summary).toContain('验证未通过')
  })
})

describe('live2d layer pipeline validation gate', () => {
  it('returns a blocked proposal without verify children when host validation fails', async () => {
    const operations = [{ type: 'rename_layer', layerId: 'l_face', name: 'AI 优化图层' }]
    const { ctx, calls } = pipelineContextOf(
      layerSnapshot(),
      (slotId, request) => {
        if (slotId === 'analyze.inspect')
          return childResultOf(slotId, request, 'completed', analysisPayload())
        if (slotId === 'script.author') {
          return childResultOf(slotId, request, 'completed', scriptPayload(operations))
        }
        return childResultOf(slotId, request, 'completed', verificationPayload())
      },
      async () => ({ ok: false, reason: 'ASSET_INVALID' })
    )
    const output = live2dLayerAgentProposalSchema.parse(await live2dLayerOptimizeDefinition.pipeline(ctx))
    expect(calls.some((call) => call.slotId.startsWith('verify.'))).toBe(false)
    expect(output.operations).toEqual([])
    expect(output.evidence.summary).toContain('确定性校验未通过')
  })
})

describe('live2d layer pipeline analysis degradation', () => {
  it('marks a failed analysis child in the script and verify notes without blocking the pipeline', async () => {
    const operations = [{ type: 'rename_layer', layerId: 'l_face', name: 'AI 优化图层' }]
    const { ctx, calls } = pipelineContextOf(layerSnapshot(), (slotId, request) => {
      if (slotId === 'analyze.inspect') {
        return childResultOf(slotId, request, 'failed')
      }
      if (slotId === 'script.author') {
        return childResultOf(slotId, request, 'completed', scriptPayload(operations))
      }
      return childResultOf(slotId, request, 'completed', verificationPayload())
    })

    const output = live2dLayerAgentProposalSchema.parse(await live2dLayerOptimizeDefinition.pipeline(ctx))

    const script = calls.find((call) => call.slotId === 'script.author')
    expect(script?.request.task).toContain('图层分析: analyze.inspect: failed (CHILD_FAILED)')
    const verifiers = calls.filter((call) => call.slotId.startsWith('verify.'))
    expect(verifiers).toHaveLength(2)
    for (const verifier of verifiers) {
      expect(verifier.request.task).toContain('图层分析: analyze.inspect: failed (CHILD_FAILED)')
    }
    expect(output.operations).toEqual(operations)
  })
})

describe('layer child projection', () => {
  it('projects task, label and pinned constraints into the analyze child context', () => {
    const sections = live2dLayerAnalyzeDefinition.projection!.project({
      steers: [],
      injected: [],
      snapshot: {
        projectVersionId: 'ver_1',
        documentId: 'doc_layers',
        documentKind: 'layers',
        intent: '修正边缘',
        task: '核对选区',
        label: 'visual analyst',
        targetLayerIds: ['l_face'],
        baseRowVersion: 2,
        baseContentHash: 'a'.repeat(64),
        pinnedConstraints: [
          {
            editRunId: 'edit_1',
            intent: '上一轮',
            targetLayerIds: ['l_face'],
            selectionMaskAssetId: null,
            summary: '保留发丝边界'
          }
        ]
      }
    })
    expect(sections.map((section) => section.id)).toEqual(['layers', 'pinned', 'samples', 'task'])
    const task = sections.find((section) => section.id === 'task')?.text ?? ''
    expect(task).toContain('task=核对选区')
    expect(task).toContain('label=visual analyst')
    expect(task.split('\n').slice(-2)).toEqual(['task=核对选区', 'label=visual analyst'])
    const pinned = sections.find((section) => section.id === 'pinned')?.text ?? ''
    expect(pinned).toContain('保留发丝边界')
    expect(pinned).toContain('edit_1')
  })
})

describe('live2d layer cut path projection', () => {
  const cutPath = {
    targetLayerId: 'l_face',
    points: [
      { x: 1, y: 1 },
      { x: 2, y: 2 }
    ],
    frontPoint: { x: 1, y: 2 }
  }

  it('projects only cut path presence and target layer, never coordinates', () => {
    const sections = live2dLayerScriptDefinition.projection!.project({
      steers: [],
      injected: [],
      snapshot: { ...layerSnapshot(), cutPath }
    })
    const task = sections.find((section) => section.id === 'task')?.text ?? ''
    expect(task).toContain('cutPath=user-provided targetLayerId=l_face')
    expect(task).not.toContain('frontPoint')
    expect(task).not.toContain('points=')
    expect(task).not.toContain('1,1')
  })

  it('freezes the cut path into child run context and task notes', async () => {
    const operations = [{ type: 'rename_layer', layerId: 'l_face', name: 'AI 优化图层' }]
    const { ctx, calls } = pipelineContextOf({ ...layerSnapshot(), cutPath }, (slotId, request) => {
      if (slotId === 'analyze.inspect') return childResultOf(slotId, request, 'completed', analysisPayload())
      if (slotId === 'script.author')
        return childResultOf(slotId, request, 'completed', scriptPayload(operations))
      return childResultOf(slotId, request, 'completed', verificationPayload())
    })
    await live2dLayerOptimizeDefinition.pipeline(ctx)
    expect(calls).toHaveLength(4)
    for (const call of calls) {
      expect(call.request.context).toMatchObject({ cutPath })
      expect(call.request.task).toContain('用户已提供权威切分线：targetLayerId=l_face')
    }
  })
})
