import { describe, expect, it } from 'vitest'
import {
  LIVE2D_RIG_DOCUMENT_SCHEMA,
  LIVE2D_RIG_MAX_PARAMETERS,
  RigDocumentError,
  assertRigReadyForBuild,
  createLive2DRigDocumentState,
  live2dRigDocumentStateSchema,
  markRigRebindRequired,
  markRigBound,
  normalizeLive2DRigDocumentState,
  validateRigDocument,
  type Live2DRigDocumentState,
  type Live2DRigParameter,
  type Live2DRigPart
} from '../live2d-rig'

const LAYER_HASH = 'a'.repeat(64)

const OTHER_LAYER_HASH = 'b'.repeat(64)

const LAYER_ITEMS = [{ id: 'layer_body' }, { id: 'layer_face' }, { id: 'layer_eyes' }]

function rigState(overrides: Partial<Live2DRigDocumentState> = {}): Live2DRigDocumentState {
  return { ...createLive2DRigDocumentState(), ...overrides }
}

function boundRigState(overrides: Partial<Live2DRigDocumentState> = {}): Live2DRigDocumentState {
  return markRigBound(rigState(overrides), LAYER_HASH)
}

function parameter(id = 'ParamAngleX'): Live2DRigParameter {
  return { id, min: -30, max: 30, defaultValue: 0 }
}

function part(overrides: Partial<Live2DRigPart> = {}): Live2DRigPart {
  return { id: 'part_face', layerIds: ['layer_face'], parentId: null, ...overrides }
}

function rigError(run: () => unknown): RigDocumentError {
  try {
    run()
  } catch (error) {
    if (error instanceof RigDocumentError) return error
    throw error
  }
  throw new Error('expected rig document validation to fail')
}

describe('live2dRigDocumentStateSchema', () => {
  it('starts a new rig document as unbound', () => {
    const state = createLive2DRigDocumentState()
    expect(state).toEqual({
      schema: LIVE2D_RIG_DOCUMENT_SCHEMA,
      sourceLayerContentHash: null,
      needsRebind: true,
      binderStateAssetId: null,
      parameters: [],
      parts: [],
      deformers: [],
      physics: null,
      validation: { passed: true, blockers: [], warnings: [] }
    })
    expect(live2dRigDocumentStateSchema.parse(state)).toEqual(state)
  })

  it('rejects unknown fields, malformed hashes and oversized parameter lists', () => {
    const state = createLive2DRigDocumentState()
    expect(() => live2dRigDocumentStateSchema.parse({ ...state, extra: true })).toThrow()
    expect(live2dRigDocumentStateSchema.safeParse({ ...state, sourceLayerContentHash: 'ABC' }).success).toBe(
      false
    )
    const parameters = Array.from({ length: LIVE2D_RIG_MAX_PARAMETERS + 1 }, (_, index) =>
      parameter(`Param${index}`)
    )
    expect(live2dRigDocumentStateSchema.safeParse({ ...state, parameters }).success).toBe(false)
  })
})

describe('normalizeLive2DRigDocumentState', () => {
  it('restores dependency-only legacy state as a complete unbound document', () => {
    expect(
      normalizeLive2DRigDocumentState({
        needsRebind: true,
        sourceLayerContentHash: LAYER_HASH
      })
    ).toEqual({
      ...createLive2DRigDocumentState(),
      sourceLayerContentHash: null
    })
  })

  it('keeps malformed schema documents invalid', () => {
    expect(normalizeLive2DRigDocumentState({ schema: 'wrong' })).toBeNull()
  })
})

describe('markRigBound', () => {
  it('stores the layer hash and clears the rebind flag without mutating the input', () => {
    const before = rigState()
    const bound = markRigBound(before, LAYER_HASH)
    expect(bound).not.toBe(before)
    expect(bound).toMatchObject({ sourceLayerContentHash: LAYER_HASH, needsRebind: false })
    expect(before).toMatchObject({ sourceLayerContentHash: null, needsRebind: true })
  })

  it('recomputes validation from the document structure', () => {
    const duplicated = rigState({ parameters: [parameter('ParamEye'), parameter('ParamEye')] })
    expect(duplicated.validation.passed).toBe(true)
    const bound = markRigBound(duplicated, LAYER_HASH)
    expect(bound.validation.passed).toBe(false)
    expect(bound.validation.blockers.join(' ')).toMatch(/duplicate rig parameter/)
  })

  it('rejects a malformed layer hash', () => {
    for (const hash of ['', 'ABC', 'a'.repeat(63)]) {
      expect(rigError(() => markRigBound(rigState(), hash)).code).toBe('RIG_INVALID')
    }
  })
})

describe('markRigRebindRequired', () => {
  it('keeps an unbound document unbound when the layer changes', () => {
    expect(markRigRebindRequired(createLive2DRigDocumentState(), LAYER_HASH)).toMatchObject({
      needsRebind: true,
      sourceLayerContentHash: null
    })
  })

  it('preserves the previously bound hash when a bound document becomes stale', () => {
    const bound = markRigBound(rigState(), OTHER_LAYER_HASH)
    expect(markRigRebindRequired(bound, LAYER_HASH)).toMatchObject({
      needsRebind: true,
      sourceLayerContentHash: OTHER_LAYER_HASH
    })
  })
})

describe('assertRigReadyForBuild', () => {
  it('accepts a bound document whose hash matches the current layer content', () => {
    expect(() => assertRigReadyForBuild(boundRigState(), LAYER_HASH)).not.toThrow()
  })

  it('rejects a document waiting for rebinding', () => {
    const error = rigError(() => assertRigReadyForBuild(rigState(), LAYER_HASH))
    expect(error.code).toBe('RIG_REBIND_REQUIRED')
    expect(error.details).toEqual({
      expectedLayerContentHash: LAYER_HASH,
      actualLayerContentHash: null
    })
  })

  it('rejects a document bound to an older layer hash', () => {
    const error = rigError(() => assertRigReadyForBuild(boundRigState(), OTHER_LAYER_HASH))
    expect(error.code).toBe('RIG_LAYER_MISMATCH')
    expect(error.details).toEqual({
      expectedLayerContentHash: OTHER_LAYER_HASH,
      actualLayerContentHash: LAYER_HASH
    })
  })

  it('rejects a document without any recorded layer binding', () => {
    const error = rigError(() => assertRigReadyForBuild(rigState({ needsRebind: false }), LAYER_HASH))
    expect(error.code).toBe('RIG_INVALID')
    expect(error.details.reason).toBe('missing_layer_binding')
  })

  it('rejects a structurally invalid document even when the hash matches', () => {
    const invalid = boundRigState({ parameters: [parameter('ParamEye'), parameter('ParamEye')] })
    const error = rigError(() => assertRigReadyForBuild(invalid, LAYER_HASH))
    expect(error.code).toBe('RIG_INVALID')
    expect(error.details.reason).toBe('validation_failed')
    expect(error.details.blockers?.join(' ')).toMatch(/duplicate rig parameter/)
  })
})

describe('validateRigDocument', () => {
  it('accepts a structurally consistent rig document', () => {
    const state = rigState({
      parameters: [parameter()],
      parts: [part({ id: 'part_body', layerIds: ['layer_body'] }), part({ parentId: 'part_body' })],
      deformers: [{ id: 'deformer_head', parentId: null }],
      physics: { schema: 'live2d-physics/1', settings: [] }
    })
    expect(validateRigDocument(state, LAYER_ITEMS)).toEqual({
      passed: true,
      blockers: [],
      warnings: []
    })
  })

  it('rejects duplicate parameter and part ids', () => {
    const state = rigState({
      parameters: [parameter('ParamEye'), parameter('ParamEye')],
      parts: [part({ id: 'part_face' }), part({ id: 'part_face' })]
    })
    const blockers = validateRigDocument(state).blockers.join(' ')
    expect(blockers).toMatch(/duplicate rig parameter id: ParamEye/)
    expect(blockers).toMatch(/duplicate rig part id: part_face/)
  })

  it('rejects inverted, out-of-range and non-finite parameter ranges', () => {
    const state = rigState({
      parameters: [
        { id: 'ParamInverted', min: 1, max: 0, defaultValue: 0 },
        { id: 'ParamOutside', min: 0, max: 1, defaultValue: 2 },
        { id: 'ParamNonFinite', min: Number.NaN, max: 1, defaultValue: 0 }
      ]
    })
    const blockers = validateRigDocument(state).blockers.join(' ')
    expect(blockers).toMatch(/rig parameter range is invalid: ParamInverted/)
    expect(blockers).toMatch(/rig parameter range is invalid: ParamOutside/)
    expect(blockers).toMatch(/rig parameter range is invalid: ParamNonFinite/)
  })

  it('rejects duplicate layer references inside one part', () => {
    const state = rigState({ parts: [part({ layerIds: ['layer_face', 'layer_face'] })] })
    expect(validateRigDocument(state).blockers.join(' ')).toMatch(
      /duplicate layer reference in rig part: part_face\/layer_face/
    )
  })

  it('checks part layer references only when the layer document is provided', () => {
    const state = rigState({ parts: [part({ layerIds: ['layer_face', 'layer_missing'] })] })
    expect(validateRigDocument(state).passed).toBe(true)
    expect(validateRigDocument(state, LAYER_ITEMS).blockers.join(' ')).toMatch(
      /rig part references unknown layer: part_face\/layer_missing/
    )
  })

  it('rejects missing parents and parent cycles', () => {
    const missing = rigState({ parts: [part({ id: 'part_left', parentId: 'part_missing' })] })
    expect(validateRigDocument(missing).blockers.join(' ')).toMatch(
      /rig part parent does not exist: part_left\/part_missing/
    )

    const selfCycle = rigState({ parts: [part({ id: 'part_loop', parentId: 'part_loop' })] })
    expect(validateRigDocument(selfCycle).blockers.join(' ')).toMatch(/rig part parent cycle: part_loop/)

    const pairCycle = rigState({
      parts: [part({ id: 'part_a', parentId: 'part_b' }), part({ id: 'part_b', parentId: 'part_a' })]
    })
    const blockers = validateRigDocument(pairCycle).blockers.join(' ')
    expect(blockers).toMatch(/rig part parent cycle: part_a/)
    expect(blockers).toMatch(/rig part parent cycle: part_b/)
  })

  it('rejects malformed deformer and physics payloads', () => {
    const state = rigState({
      deformers: [null as unknown as Record<string, unknown>],
      physics: 'not-an-object' as unknown as Record<string, unknown>
    })
    const blockers = validateRigDocument(state).blockers.join(' ')
    expect(blockers).toMatch(/rig deformer is not an object: 0/)
    expect(blockers).toMatch(/rig physics must be an object or null/)
  })

  it('warns about parts without layers without blocking the document', () => {
    const validation = validateRigDocument(rigState({ parts: [part({ layerIds: [] })] }))
    expect(validation.passed).toBe(true)
    expect(validation.warnings.join(' ')).toMatch(/rig part has no layers: part_face/)
  })
})
