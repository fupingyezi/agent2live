import { describe, expect, it } from 'vitest'
import {
  LIVE2D_RIG_MAX_DEFORMERS,
  createLive2DRigDocumentState,
  type Live2DRigDocumentState
} from '../live2d-rig'
import {
  RigOperationError,
  applyRigOperations,
  live2dRigAgentProposalSchema,
  rigOperationsSchema,
  rigValidateInputSchema,
  rigValidateResultSchema,
  startLive2DRigAgentRunInputSchema,
  validateRigOperations,
  type RigOperation
} from '../live2d-rig-operations'

const LAYER_HASH = 'a'.repeat(64)

const OTHER_LAYER_HASH = 'b'.repeat(64)

const LAYER_ITEMS = [{ id: 'l_body' }, { id: 'l_face' }, { id: 'l_eyes' }]

function state(): Live2DRigDocumentState {
  return {
    ...createLive2DRigDocumentState(),
    sourceLayerContentHash: LAYER_HASH,
    needsRebind: false,
    parameters: [
      { id: 'p_angle', min: -30, max: 30, defaultValue: 0 },
      { id: 'p_eye', min: 0, max: 1, defaultValue: 1 }
    ],
    parts: [
      { id: 'part_head', layerIds: ['l_body', 'l_face'], parentId: null },
      { id: 'part_eyes', layerIds: ['l_eyes'], parentId: 'part_head' }
    ]
  }
}

function codes(operations: RigOperation[], options: Parameters<typeof validateRigOperations>[2] = {}) {
  return validateRigOperations(state(), operations, options).blockers.map((blocker) => blocker.code)
}

function rejected(run: () => unknown): RigOperationError {
  try {
    run()
  } catch (error) {
    if (error instanceof RigOperationError) return error
    throw error
  }
  throw new Error('expected rig operations to be rejected')
}

describe('applyRigOperations', () => {
  it('adds and updates parameters without mutating the base state', () => {
    const base = state()
    const snapshot = structuredClone(base)
    const next = applyRigOperations(base, [
      { type: 'add_parameter', parameter: { id: 'p_mouth', min: 0, max: 1, defaultValue: 0 } },
      { type: 'set_parameter', parameterId: 'p_angle', max: 45 }
    ])
    expect(base).toEqual(snapshot)
    expect(next).not.toBe(base)
    expect(next.parameters).toEqual([
      { id: 'p_angle', min: -30, max: 45, defaultValue: 0 },
      { id: 'p_eye', min: 0, max: 1, defaultValue: 1 },
      { id: 'p_mouth', min: 0, max: 1, defaultValue: 0 }
    ])
  })

  it('removes parameters and parts while preserving remaining ids', () => {
    const next = applyRigOperations(state(), [
      { type: 'remove_parameter', parameterId: 'p_eye' },
      { type: 'remove_part', partId: 'part_eyes' }
    ])
    expect(next.parameters.map((parameter) => parameter.id)).toEqual(['p_angle'])
    expect(next.parts).toEqual([{ id: 'part_head', layerIds: ['l_body', 'l_face'], parentId: null }])
  })

  it('adds and reparents parts with unique layer references', () => {
    const next = applyRigOperations(
      state(),
      [
        { type: 'add_part', part: { id: 'part_mouth', layerIds: ['l_face'], parentId: 'part_head' } },
        { type: 'set_part', partId: 'part_eyes', parentId: null }
      ],
      { layerItems: LAYER_ITEMS }
    )
    expect(next.parts.find((part) => part.id === 'part_mouth')?.parentId).toBe('part_head')
    expect(next.parts.find((part) => part.id === 'part_eyes')?.parentId).toBeNull()
    expect(next.validation.passed).toBe(true)
  })

  it('writes deformers and physics by index', () => {
    const next = applyRigOperations(state(), [
      { type: 'set_deformer', deformerIndex: 0, deformer: { id: 'd_warp', kind: 'warp' } },
      { type: 'set_deformer', deformerIndex: 1, deformer: { id: 'd_rot', kind: 'rotation' } },
      { type: 'set_physics', physics: { hair: { length: 2 } } }
    ])
    expect(next.deformers).toEqual([
      { id: 'd_warp', kind: 'warp' },
      { id: 'd_rot', kind: 'rotation' }
    ])
    expect(next.physics).toEqual({ hair: { length: 2 } })
    expect(applyRigOperations(next, [{ type: 'set_physics', physics: null }]).physics).toBeNull()
  })

  it('rejects appending deformers beyond the document cap', () => {
    const deformers = Array.from({ length: LIVE2D_RIG_MAX_DEFORMERS }, (_, index) => ({
      id: `d_${index}`
    }))
    const base = { ...state(), deformers }
    const overflow = validateRigOperations(base, [
      {
        type: 'set_deformer',
        deformerIndex: LIVE2D_RIG_MAX_DEFORMERS,
        deformer: { id: 'd_overflow' }
      }
    ])
    expect(overflow.valid).toBe(false)
    expect(overflow.blockers.map((blocker) => blocker.message).join(' ')).toMatch(
      /cannot exceed 128 deformers/
    )

    const replaced = applyRigOperations(base, [
      {
        type: 'set_deformer',
        deformerIndex: LIVE2D_RIG_MAX_DEFORMERS - 1,
        deformer: { id: 'd_replaced' }
      }
    ])
    expect(replaced.deformers).toHaveLength(LIVE2D_RIG_MAX_DEFORMERS)
    expect(replaced.deformers[LIVE2D_RIG_MAX_DEFORMERS - 1]).toEqual({ id: 'd_replaced' })
  })

  it('lets the user complete a binding and recomputes validation', () => {
    const next = applyRigOperations(
      { ...state(), needsRebind: true, sourceLayerContentHash: OTHER_LAYER_HASH },
      [
        {
          type: 'set_binder_state',
          needsRebind: false,
          sourceLayerContentHash: LAYER_HASH,
          binderStateAssetId: 'ast_binder'
        }
      ],
      { actor: 'user', layerItems: LAYER_ITEMS }
    )
    expect(next).toMatchObject({
      needsRebind: false,
      sourceLayerContentHash: LAYER_HASH,
      binderStateAssetId: 'ast_binder'
    })
    expect(next.validation.passed).toBe(true)
  })

  it('rejects binder state changes from AI', () => {
    const error = rejected(() =>
      applyRigOperations(
        state(),
        [{ type: 'set_binder_state', needsRebind: false, sourceLayerContentHash: LAYER_HASH }],
        { actor: 'ai' }
      )
    )
    expect(error.blockers.map((blocker) => blocker.code)).toEqual(['RIG_BINDING_OP_DENIED'])
  })
})

describe('validateRigOperations', () => {
  it('reports unknown parameters, parts and operation shapes', () => {
    expect(
      codes([
        { type: 'set_parameter', parameterId: 'p_missing', max: 1 },
        { type: 'remove_part', partId: 'part_missing' },
        { type: 'explode_part', partId: 'part_head' } as unknown as RigOperation
      ])
    ).toEqual(['RIG_PARAMETER_NOT_FOUND', 'RIG_PART_NOT_FOUND', 'OPERATION_UNKNOWN'])
  })

  it('rejects duplicate ids and invalid ranges', () => {
    expect(
      codes([
        { type: 'add_parameter', parameter: { id: 'p_angle', min: 0, max: 1, defaultValue: 0 } },
        { type: 'set_parameter', parameterId: 'p_eye', min: 2 },
        { type: 'add_part', part: { id: 'part_head', layerIds: ['l_face'], parentId: null } }
      ])
    ).toEqual(['RIG_DUPLICATE_ID', 'RIG_INVALID_RANGE', 'RIG_DUPLICATE_ID'])
  })

  it('rejects foreign layers and duplicate layer references', () => {
    expect(
      codes(
        [
          { type: 'set_part', partId: 'part_eyes', layerIds: ['l_foreign'] },
          { type: 'add_part', part: { id: 'part_x', layerIds: ['l_face', 'l_face'], parentId: null } }
        ],
        { layerItems: LAYER_ITEMS }
      )
    ).toEqual(['RIG_FOREIGN_LAYER', 'RIG_DUPLICATE_ID'])
  })

  it('rejects part cycles and removing referenced parents', () => {
    expect(
      codes([
        { type: 'set_part', partId: 'part_head', parentId: 'part_eyes' },
        { type: 'remove_part', partId: 'part_head' }
      ])
    ).toEqual(['RIG_INVALID_STATE', 'RIG_INVALID_STATE'])
  })

  it('accepts the operation batch schema and rejects unknown proposal fields', () => {
    const operations = [{ type: 'set_parameter', parameterId: 'p_angle', max: 20 }]
    expect(rigOperationsSchema.safeParse(operations).success).toBe(true)
    expect(
      rigOperationsSchema.safeParse([{ type: 'set_parameter', parameterId: 'p_angle', extra: true }]).success
    ).toBe(false)
    const proposal = {
      intent: '调整头部角度',
      operations,
      evidence: { summary: '已通过局部预览验证' }
    }
    expect(live2dRigAgentProposalSchema.safeParse(proposal).success).toBe(true)
    expect(live2dRigAgentProposalSchema.safeParse({ ...proposal, extra: true }).success).toBe(false)
    const binderProposal = live2dRigAgentProposalSchema.parse({
      ...proposal,
      operations: [{ type: 'set_binder_state', needsRebind: false }]
    })
    expect(
      validateRigOperations(state(), binderProposal.operations, { actor: 'ai' }).blockers.map(
        (blocker) => blocker.code
      )
    ).toEqual(['RIG_BINDING_OP_DENIED'])
  })

  it('validates the start input and allows an empty target part list', () => {
    expect(
      startLive2DRigAgentRunInputSchema.safeParse({
        intent: '修正眨眼',
        targetPartIds: ['part_eyes'],
        expectedDocumentRowVersion: 3
      }).success
    ).toBe(true)
    expect(
      startLive2DRigAgentRunInputSchema.safeParse({
        intent: '修正眨眼',
        targetPartIds: [],
        expectedDocumentRowVersion: 3
      }).success
    ).toBe(true)
  })
})

describe('rigValidate contracts', () => {
  it('accepts typed operations and structured block/warning issues', () => {
    expect(
      rigValidateInputSchema.parse({
        documentId: 'doc_rig',
        operations: [{ type: 'set_parameter', parameterId: 'p_angle', max: 20 }]
      })
    ).toMatchObject({ documentId: 'doc_rig' })
    expect(
      rigValidateResultSchema.parse({
        schemaVersion: 'live2d-rig-validation/1',
        documentId: 'doc_rig',
        ok: false,
        issues: [
          { severity: 'block', code: 'RIG_FOREIGN_LAYER', message: 'missing', partId: 'part_eyes' },
          { severity: 'warning', code: 'TARGET_OUT_OF_SCOPE', message: 'scope', partId: 'part_head' }
        ]
      })
    ).toMatchObject({ ok: false })
  })

  it('rejects unknown severities', () => {
    expect(() =>
      rigValidateResultSchema.parse({
        schemaVersion: 'live2d-rig-validation/1',
        documentId: 'doc_rig',
        ok: false,
        issues: [{ severity: 'error', code: 'X', message: 'bad' }]
      })
    ).toThrow()
  })
})
