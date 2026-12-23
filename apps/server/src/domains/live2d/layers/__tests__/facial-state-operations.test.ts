import { describe, expect, it } from 'vitest'
import {
  applyLayerOperations,
  live2dLayerDocumentStateSchema,
  resolveLayerVisibility,
  type LayerOperation,
  type Live2DLayerDocumentItem,
  type Live2DLayerDocumentState,
  type Live2DLayerStateResult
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
import { deriveFacialStateOperations } from '../facial-state-operations'

async function fixture(variant: FacialFixtureVariant = 'default') {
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
  const inventory = await analyzeFacialParts({ state, openContent })
  return { state, inventory }
}

function readyResult(
  id: string,
  label: string,
  hideLayerIds: string[],
  newLayers: Array<{ name: string; bbox: [number, number, number, number]; role?: 'eyes' | 'mouth' }>
): Live2DLayerStateResult {
  return {
    id,
    kind: 'add_layer_state',
    label,
    status: 'ready',
    hideLayerIds,
    newLayers: newLayers.map((layer) => ({
      role: layer.role ?? 'eyes',
      name: layer.name,
      bbox: layer.bbox,
      pixelAssetId: `ast_${layer.name}`,
      previewAssetId: `ast_${layer.name}`
    })),
    evidence: { summary: label }
  }
}

function applyTo(base: Live2DLayerDocumentState, operations: LayerOperation[]): Live2DLayerDocumentState {
  return applyLayerOperations(base, operations, { actor: 'ai' })
}

describe('deriveFacialStateOperations', () => {
  it('completes the eleven-layer closed-eye hide set from part groups and inserts lines under occluders', async () => {
    const { state, inventory } = await fixture()
    const derived = deriveFacialStateOperations({
      state,
      inventory,
      actionKey: 'eyes.closed',
      label: '闭眼',
      source: 'agent',
      result: readyResult(
        'eyes.closed',
        '闭眼',
        ['eye_left_lash', 'eye_right_lash'],
        [
          { name: '左眼线', bbox: [64, 112, 112, 120], role: 'eyes' },
          { name: '右眼线', bbox: [144, 112, 192, 120], role: 'eyes' }
        ]
      )
    })
    expect(derived.ok).toBe(true)
    if (!derived.ok) return
    expect(derived.hideLayerIds).toEqual([
      'eye_shadow',
      'eye_left_white',
      'eye_left_iris',
      'eye_left_pupil',
      'eye_left_highlight',
      'eye_left_lash',
      'eye_right_white',
      'eye_right_iris',
      'eye_right_pupil',
      'eye_right_highlight',
      'eye_right_lash'
    ])
    expect(derived.normalizedNames).toEqual(['闭眼·左眼线', '闭眼·右眼线'])
    const addLayers = derived.operations.filter((operation) => operation.type === 'add_layer')
    expect(addLayers).toHaveLength(2)
    expect(addLayers[0]).toMatchObject({
      type: 'add_layer',
      afterLayerId: 'eye_right_lash',
      layer: { visible: false, source: { kind: 'layer_state' } }
    })
    expect(addLayers[1]?.afterLayerId).toBe(addLayers[0]?.layer.id)
    expect(derived.operations.at(-1)).toMatchObject({
      type: 'add_layer_state',
      state: {
        id: 'eyes.closed',
        label: '闭眼',
        hideLayerIds: derived.hideLayerIds,
        showLayerIds: derived.showLayerIds,
        source: 'agent'
      }
    })

    const next = applyTo(state, derived.operations)
    const indexOf = (layerId: string) => next.items.findIndex((item) => item.id === layerId)
    expect(indexOf(derived.showLayerIds[0]!)).toBe(indexOf('eye_right_lash') + 1)
    expect(indexOf(derived.showLayerIds[1]!)).toBe(indexOf('eye_right_lash') + 2)
    expect(indexOf('brows')).toBeGreaterThan(indexOf(derived.showLayerIds[1]!))
    expect(indexOf('glasses')).toBeGreaterThan(indexOf(derived.showLayerIds[1]!))
    expect(indexOf('face')).toBeLessThan(indexOf(derived.showLayerIds[0]!))
    expect(next.layerStates).toEqual([
      expect.objectContaining({ id: 'eyes.closed', hideLayerIds: derived.hideLayerIds })
    ])
  })

  it('orders multi-layer mouth parts from cavity to lip line and completes hidden mouth layers', async () => {
    const { state, inventory } = await fixture()
    const derived = deriveFacialStateOperations({
      state,
      inventory,
      actionKey: 'mouth.open',
      label: '张嘴',
      source: 'agent',
      result: readyResult(
        'mouth.open',
        '张嘴',
        ['mouth_line'],
        [
          { name: '唇线', bbox: [104, 156, 152, 162], role: 'mouth' },
          { name: '口腔', bbox: [112, 164, 144, 184], role: 'mouth' },
          { name: '牙齿', bbox: [116, 166, 140, 174], role: 'mouth' }
        ]
      )
    })
    expect(derived.ok).toBe(true)
    if (!derived.ok) return
    expect(derived.hideLayerIds).toEqual(['mouth_inner', 'mouth_teeth', 'mouth_line'])
    expect(derived.normalizedNames).toEqual(['张嘴·口腔', '张嘴·牙齿', '张嘴·唇线'])
    const next = applyTo(state, derived.operations)
    const newIds = derived.showLayerIds
    expect(next.items.findIndex((item) => item.id === newIds[0]!)).toBe(
      next.items.findIndex((item) => item.id === 'mouth_line') + 1
    )
    expect(next.items.findIndex((item) => item.id === newIds[1]!)).toBe(
      next.items.findIndex((item) => item.id === newIds[0]!) + 1
    )
    expect(next.items.findIndex((item) => item.id === newIds[2]!)).toBe(
      next.items.findIndex((item) => item.id === newIds[1]!) + 1
    )
    expect(next.items.findIndex((item) => item.id === 'brows')).toBeGreaterThan(
      next.items.findIndex((item) => item.id === newIds[2]!)
    )
  })

  it('rejects hiding protected layers or layers outside the action groups', async () => {
    const { state, inventory } = await fixture()
    for (const hiddenLayerId of ['glasses', 'face', 'mouth_line']) {
      const result = deriveFacialStateOperations({
        state,
        inventory,
        actionKey: 'eyes.closed',
        label: '闭眼',
        source: 'agent',
        result: readyResult(
          'eyes.closed',
          '闭眼',
          [hiddenLayerId],
          [{ name: '眼线', bbox: [64, 112, 112, 120] }]
        )
      })
      expect(result.ok).toBe(false)
      if (result.ok) continue
      expect(result.blockers[0]?.code).toBe('HIDE_OUT_OF_SCOPE')
    }
    const mouthOutOfScope = deriveFacialStateOperations({
      state,
      inventory,
      actionKey: 'mouth.open',
      label: '张嘴',
      source: 'agent',
      result: readyResult(
        'mouth.open',
        '张嘴',
        ['eye_left_white'],
        [{ name: '口腔', bbox: [112, 164, 144, 184], role: 'mouth' }]
      )
    })
    expect(mouthOutOfScope.ok).toBe(false)
    if (!mouthOutOfScope.ok) expect(mouthOutOfScope.blockers[0]?.code).toBe('HIDE_OUT_OF_SCOPE')
  })

  it('blocks single-eye actions when layers are shared and lets double-eye close hide the shared layer once', async () => {
    const { state, inventory } = await fixture('shared_eyes')
    const single = deriveFacialStateOperations({
      state,
      inventory,
      actionKey: 'eyes.left.closed',
      label: '左眼闭合',
      source: 'agent',
      result: readyResult(
        'eyes.left.closed',
        '左眼闭合',
        ['eyes_shared'],
        [{ name: '左眼线', bbox: [64, 112, 112, 120] }]
      )
    })
    expect(single.ok).toBe(false)
    if (!single.ok) expect(single.blockers.map((blocker) => blocker.code)).toContain('SHARED_EYE_LAYER')
    const both = deriveFacialStateOperations({
      state,
      inventory,
      actionKey: 'eyes.closed',
      label: '闭眼',
      source: 'agent',
      result: readyResult('eyes.closed', '闭眼', [], [{ name: '眼线', bbox: [64, 112, 112, 120] }])
    })
    expect(both.ok).toBe(true)
    if (both.ok) expect(both.hideLayerIds).toEqual(['eyes_shared'])
  })

  it('blocks baked faces, coverage holes and occluders that sit below the target stack', async () => {
    const baked = await fixture('baked_face')
    const bakedResult = deriveFacialStateOperations({
      state: baked.state,
      inventory: baked.inventory,
      actionKey: 'eyes.closed',
      label: '闭眼',
      source: 'agent',
      result: readyResult('eyes.closed', '闭眼', [], [{ name: '眼线', bbox: [64, 112, 112, 120] }])
    })
    expect(bakedResult.ok).toBe(false)
    if (!bakedResult.ok) {
      expect(bakedResult.blockers.map((blocker) => blocker.code)).toContain('FACE_BAKED')
    }

    const hole = await fixture('hole_face')
    const holeResult = deriveFacialStateOperations({
      state: hole.state,
      inventory: hole.inventory,
      actionKey: 'eyes.closed',
      label: '闭眼',
      source: 'agent',
      result: readyResult('eyes.closed', '闭眼', [], [{ name: '眼线', bbox: [64, 112, 112, 120] }])
    })
    expect(holeResult.ok).toBe(false)
    if (!holeResult.ok) {
      expect(holeResult.blockers.map((blocker) => blocker.code)).toContain('COVERAGE_HOLE')
    }

    const base = await fixture()
    const glassesIndex = base.state.items.findIndex((item) => item.id === 'glasses')
    const reordered = [...base.state.items]
    const [glasses] = reordered.splice(glassesIndex, 1)
    reordered.splice(4, 0, glasses!)
    const reorderedState = live2dLayerDocumentStateSchema.parse({
      ...base.state,
      items: reordered
    })
    const occludedInventory = {
      ...base.inventory,
      groups: base.inventory.groups.map((group) =>
        group.id === 'eyes.left' || group.id === 'eyes.right' || group.id === 'eyes.shared'
          ? { ...group, protectedIds: [...new Set([...group.protectedIds, 'glasses'])] }
          : group
      )
    }
    const blocked = deriveFacialStateOperations({
      state: reorderedState,
      inventory: occludedInventory,
      actionKey: 'eyes.closed',
      label: '闭眼',
      source: 'agent',
      result: readyResult('eyes.closed', '闭眼', [], [{ name: '眼线', bbox: [64, 112, 112, 120] }])
    })
    expect(blocked.ok).toBe(false)
    if (!blocked.ok) expect(blocked.blockers.map((blocker) => blocker.code)).toContain('NO_SAFE_ORDER')
  })

  it('never forces a manually hidden base layer to become visible in any state', async () => {
    const { state, inventory } = await fixture()
    const withHidden = live2dLayerDocumentStateSchema.parse({
      ...state,
      items: state.items.map((item) =>
        item.id === 'eye_left_highlight' ? { ...item, visible: false } : item
      )
    })
    const derived = deriveFacialStateOperations({
      state: withHidden,
      inventory,
      actionKey: 'eyes.closed',
      label: '闭眼',
      source: 'agent',
      result: readyResult('eyes.closed', '闭眼', [], [{ name: '眼线', bbox: [64, 112, 112, 120] }])
    })
    expect(derived.ok).toBe(true)
    if (!derived.ok) return
    const next = applyTo(withHidden, derived.operations)
    expect(resolveLayerVisibility(next, null).has('eye_left_highlight')).toBe(false)
    expect(resolveLayerVisibility(next, 'eyes.closed').has('eye_left_highlight')).toBe(false)
    expect(resolveLayerVisibility(next, 'eyes.closed').has(derived.showLayerIds[0]!)).toBe(true)
    expect(resolveLayerVisibility(next, null).has(derived.showLayerIds[0]!)).toBe(false)
  })
})
