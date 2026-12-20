import { describe, expect, it } from 'vitest'
import { createLive2DRigDocumentState, type Live2DRigDocumentState } from '@agent2live/contracts'
import { evaluateRigProposal, type RigProposalFacts } from '../rig-agent-validation'

const LAYER_ITEMS = [{ id: 'l_body' }, { id: 'l_face' }, { id: 'l_eyes' }]

function state(): Live2DRigDocumentState {
  return {
    ...createLive2DRigDocumentState(),
    sourceLayerContentHash: 'a'.repeat(64),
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

function facts(overrides: Partial<RigProposalFacts> = {}): RigProposalFacts {
  return {
    documentId: 'doc_rig',
    targetPartIds: ['part_eyes'],
    state: state(),
    layerItems: LAYER_ITEMS,
    ...overrides
  }
}

function evaluate(operations: unknown, overrides: Partial<RigProposalFacts> = {}) {
  return evaluateRigProposal({ operations, facts: facts(overrides) })
}

describe('evaluateRigProposal', () => {
  it('accepts valid typed operations', () => {
    const result = evaluate([
      { type: 'set_parameter', parameterId: 'p_eye', min: -1, max: 1, defaultValue: 0.4 },
      { type: 'set_part', partId: 'part_eyes', layerIds: ['l_eyes'], parentId: 'part_head' }
    ])
    expect(result.issues).toEqual([])
    expect(result.candidateState?.parameters.find((item) => item.id === 'p_eye')).toMatchObject({
      min: -1,
      max: 1,
      defaultValue: 0.4
    })
  })

  it('blocks malformed and empty operations', () => {
    expect(evaluate([{ type: 'explode_part', partId: 'part_head' }]).issues).toEqual([
      expect.objectContaining({ severity: 'block', code: 'OPERATIONS_INVALID' })
    ])
    expect(evaluate([]).issues).toEqual([
      expect.objectContaining({ severity: 'block', code: 'OPERATIONS_EMPTY' })
    ])
  })

  it('blocks operations rejected by rig validation', () => {
    const binder = evaluate([{ type: 'set_binder_state', needsRebind: false }])
    expect(binder.candidateState).toBeNull()
    expect(binder.issues).toEqual([
      expect.objectContaining({ severity: 'block', code: 'RIG_BINDING_OP_DENIED' })
    ])
    const foreign = evaluate([{ type: 'set_part', partId: 'part_eyes', layerIds: ['l_foreign'] }])
    expect(foreign.candidateState).toBeNull()
    expect(foreign.issues).toEqual([
      expect.objectContaining({ severity: 'block', code: 'RIG_FOREIGN_LAYER' })
    ])
  })

  it('warns about part operations outside the target set without blocking', () => {
    const result = evaluate([{ type: 'set_part', partId: 'part_head', layerIds: ['l_body'] }])
    expect(result.candidateState).not.toBeNull()
    expect(result.issues).toEqual([
      expect.objectContaining({
        severity: 'warning',
        code: 'TARGET_OUT_OF_SCOPE',
        partId: 'part_head'
      })
    ])
  })

  it('allows operations on a part introduced by the same proposal', () => {
    const result = evaluate([
      {
        type: 'add_part',
        part: { id: 'part_new', layerIds: ['l_eyes'], parentId: 'part_eyes' }
      },
      { type: 'set_part', partId: 'part_new', layerIds: [] }
    ])
    expect(result.candidateState?.parts.find((part) => part.id === 'part_new')?.layerIds).toEqual([])
    expect(result.issues).toEqual([
      expect.objectContaining({ severity: 'warning', code: 'DOCUMENT_VALIDATION_WARNING' })
    ])
  })

  it('treats an empty target list as whole-document scope', () => {
    const result = evaluate([{ type: 'set_part', partId: 'part_head', layerIds: ['l_body'] }], {
      targetPartIds: []
    })
    expect(result.issues).toEqual([])
  })
})

describe('PSD2Live project archives', () => {
  it('limits saved project proposals to editable operations and real non-neutral warp keys', () => {
    const project = {
      ...state(),
      psd2live: { sha256: 'e'.repeat(64), version: '3.4.0' },
      deformers: [{ target: 'warp:head' }]
    }
    const move = {
      type: 'translate_axis',
      target: 'warp:head',
      parameterId: 'p_angle',
      value: 15,
      delta: [0.02, 0]
    }
    expect(evaluate([move], { state: project }).issues).toEqual([])
    for (const op of [
      { ...move, target: 'warp:unknown' },
      { ...move, value: 0 },
      { ...move, value: 60 },
      { ...move, delta: [0, 0] },
      { type: 'set_physics', physics: null }
    ]) {
      expect(evaluate([op], { state: project }).candidateState).toBeNull()
    }
  })
})

it('permits mesh binding only to a known parent of an archived project', () => {
  const project = {
    ...state(),
    psd2live: { sha256: 'e'.repeat(64), version: '3.4.0' },
    deformers: [{ target: 'warp:hand' }]
  }
  const binding = { type: 'bind_mesh', targets: ['mesh:case', 'mesh:screen'], parent: 'warp:hand' }
  expect(evaluate([binding], { state: project }).issues).toEqual([])
  for (const op of [
    { ...binding, parent: 'warp:missing' },
    { ...binding, targets: ['warp:prop'] },
    { ...binding, targets: [] }
  ])
    expect(evaluate([op], { state: project }).candidateState).toBeNull()
  expect(evaluate([binding]).candidateState).toBeNull()
})
