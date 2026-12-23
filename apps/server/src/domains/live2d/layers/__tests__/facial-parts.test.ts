import { describe, expect, it } from 'vitest'
import {
  facialPartInventorySchema,
  live2dLayerDocumentStateSchema,
  type Live2DLayerDocumentItem,
  type Live2DLayerDocumentState
} from '@agent2live/contracts'
import {
  FACIAL_FIXTURE_FACE_HOLE,
  FACIAL_FIXTURE_HEIGHT,
  FACIAL_FIXTURE_WIDTH,
  facialFixtureLayerPng,
  facialFixtureLayers,
  type FacialFixtureVariant
} from '../../../../../tests/helpers/live2d-psd-fixture'
import { analyzeFacialParts } from '../facial-parts'

async function fixtureInventory(variant: FacialFixtureVariant = 'default') {
  const specs = facialFixtureLayers(variant)
  const bytesById = new Map<string, Buffer>()
  const items: Live2DLayerDocumentItem[] = []
  for (const spec of specs) {
    const assetId = `ast_${spec.id}`
    bytesById.set(
      assetId,
      await facialFixtureLayerPng(
        spec,
        variant === 'hole_face' && spec.id === 'face' ? { hole: FACIAL_FIXTURE_FACE_HOLE } : {}
      )
    )
    items.push({
      id: spec.id,
      name: spec.name,
      role: spec.role,
      bbox: [spec.bbox[0], spec.bbox[1], spec.bbox[2], spec.bbox[3]],
      visible: spec.visible,
      opacity: spec.opacity,
      blendMode: spec.blendMode,
      previewAssetId: assetId,
      pixelAssetId: assetId,
      locked: spec.locked
    })
  }
  const state: Live2DLayerDocumentState = live2dLayerDocumentStateSchema.parse({
    schema: 'live2d-layer-document/1',
    sourceKind: 'psd_import',
    width: FACIAL_FIXTURE_WIDTH,
    height: FACIAL_FIXTURE_HEIGHT,
    bindingReadyPsdAssetId: 'ast_face',
    previewSpace: 'layer',
    items,
    validation: { passed: true, blockers: [], warnings: [] }
  })
  const openContent = (assetId: string) => {
    const bytes = bytesById.get(assetId)
    if (bytes === undefined) throw new Error(`missing asset ${assetId}`)
    return { bytes }
  }
  return { state, openContent }
}

describe('analyzeFacialParts', () => {
  it('groups both eye stacks, shared shadow, mouth and protected layers from the fixture', async () => {
    const { state, openContent } = await fixtureInventory()
    const inventory = await analyzeFacialParts({ state, openContent })
    expect(facialPartInventorySchema.parse(inventory)).toEqual(inventory)
    const groupOf = (id: string) => inventory.groups.find((group) => group.id === id)
    expect(groupOf('eyes.left')?.replaceIds).toEqual([
      'eye_left_white',
      'eye_left_iris',
      'eye_left_pupil',
      'eye_left_highlight',
      'eye_left_lash'
    ])
    expect(groupOf('eyes.right')?.replaceIds).toEqual([
      'eye_right_white',
      'eye_right_iris',
      'eye_right_pupil',
      'eye_right_highlight',
      'eye_right_lash'
    ])
    expect(groupOf('eyes.shared')?.replaceIds).toEqual(['eye_shadow'])
    expect(groupOf('mouth')?.replaceIds).toEqual(['mouth_inner', 'mouth_teeth', 'mouth_line'])
    expect(inventory.protectedIds).toEqual(
      expect.arrayContaining(['face', 'body', 'brows', 'glasses', 'bangs'])
    )
    expect(inventory.protectedIds).not.toContain('decoration')
    expect(inventory.unresolvedIds).toEqual([])
    expect(inventory.blockers).toEqual([
      expect.objectContaining({ code: 'SHARED_EYE_LAYER', layerIds: ['eye_shadow'] })
    ])
    expect(groupOf('eyes.left')?.confirmedSource).toBe('auto')
    expect(groupOf('eyes.left')?.fingerprint).toMatch(/^[0-9a-f]{64}$/)
  })

  it('blocks eye actions when hiding the eye layers would leave transparent holes', async () => {
    const { state, openContent } = await fixtureInventory('hole_face')
    const inventory = await analyzeFacialParts({ state, openContent })
    const holes = inventory.blockers.filter((blocker) => blocker.code === 'COVERAGE_HOLE')
    expect(holes.length).toBeGreaterThan(0)
    expect(holes.flatMap((blocker) => blocker.groupIds)).toEqual(
      expect.arrayContaining(['eyes.left', 'eyes.right'])
    )
  })

  it('keeps a shared eye stack in the shared group so single-eye actions can be blocked', async () => {
    const { state, openContent } = await fixtureInventory('shared_eyes')
    const inventory = await analyzeFacialParts({ state, openContent })
    const groupOf = (id: string) => inventory.groups.find((group) => group.id === id)
    expect(groupOf('eyes.shared')?.replaceIds).toEqual(['eyes_shared'])
    expect(groupOf('eyes.left')?.replaceIds).toEqual([])
    expect(groupOf('eyes.right')?.replaceIds).toEqual([])
    expect(inventory.blockers.map((blocker) => blocker.code)).toContain('SHARED_EYE_LAYER')
  })

  it('detects eyes baked into the face layer and blocks closed-eye generation', async () => {
    const { state, openContent } = await fixtureInventory('baked_face')
    const inventory = await analyzeFacialParts({ state, openContent })
    expect(inventory.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'FACE_BAKED', groupIds: expect.arrayContaining(['eyes.left']) })
      ])
    )
    expect(inventory.unresolvedIds).toContain('face')
  })

  it('applies a confirmed grouping and records its source and fingerprint change', async () => {
    const { state, openContent } = await fixtureInventory()
    const auto = await analyzeFacialParts({ state, openContent })
    const confirmed = await analyzeFacialParts({
      state,
      openContent,
      confirmation: {
        groups: [
          {
            id: 'eyes.left',
            replaceIds: ['eye_left_white', 'eye_left_iris', 'eye_left_pupil', 'eye_left_highlight']
          }
        ]
      }
    })
    const left = confirmed.groups.find((group) => group.id === 'eyes.left')
    expect(left).toMatchObject({
      confirmedSource: 'user',
      replaceIds: ['eye_left_white', 'eye_left_iris', 'eye_left_pupil', 'eye_left_highlight']
    })
    expect(left?.fingerprint).not.toBe(auto.groups[0]?.fingerprint)
    expect(confirmed.baseFingerprint).not.toBe(auto.baseFingerprint)

    const invalid = await analyzeFacialParts({
      state,
      openContent,
      confirmation: { groups: [{ id: 'mouth', replaceIds: ['missing_layer'] }] }
    })
    expect(invalid.blockers.map((blocker) => blocker.code)).toContain('CONFIRMATION_INVALID')
  })
})
