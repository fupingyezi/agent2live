import { describe, expect, it } from 'vitest'
import { LIVE2D_STAGES } from '@agent2live/contracts'
import {
  canAdvanceLive2DStage,
  canMoveLive2DStage,
  hashLive2DDocumentState,
  nextLive2DStages
} from '../../../src/domains/live2d/state'

describe('live2d stage order', () => {
  it('advances exactly one step along the canonical order', () => {
    for (let index = 0; index < LIVE2D_STAGES.length - 1; index += 1) {
      const from = LIVE2D_STAGES[index]!
      const to = LIVE2D_STAGES[index + 1]!
      expect(canAdvanceLive2DStage(from, to)).toBe(true)
      expect(nextLive2DStages(from)).toEqual([to])
    }
    expect(nextLive2DStages('handed_off')).toEqual([])
  })

  it('rejects forward skips and backward moves when asking for an advance', () => {
    expect(canAdvanceLive2DStage('preparation', 'psd')).toBe(false)
    expect(canAdvanceLive2DStage('layers', 'preparation')).toBe(false)
    expect(canAdvanceLive2DStage('handoff_ready', 'handed_off')).toBe(true)
  })

  it('allows backward corrections from any stage including handed_off', () => {
    expect(canMoveLive2DStage('preparation', 'layers')).toBe(true)
    expect(canMoveLive2DStage('psd', 'layers')).toBe(true)
    expect(canMoveLive2DStage('handoff_ready', 'preparation')).toBe(true)
    expect(canMoveLive2DStage('handed_off', 'handoff_ready')).toBe(true)
    expect(canMoveLive2DStage('handed_off', 'rig')).toBe(true)
    expect(canMoveLive2DStage('preparation', 'psd')).toBe(false)
    expect(canMoveLive2DStage('layers', 'layers')).toBe(false)
  })
})

describe('live2d document state hash', () => {
  it('hashes canonical state so key order does not change the digest', () => {
    const digest = hashLive2DDocumentState({ layers: [], meta: { visible: true, zIndex: 1 } })
    expect(digest).toMatch(/^[0-9a-f]{64}$/)
    expect(hashLive2DDocumentState({ meta: { zIndex: 1, visible: true }, layers: [] })).toBe(digest)
    expect(hashLive2DDocumentState({})).toBe(hashLive2DDocumentState({}))
    expect(hashLive2DDocumentState({ layers: [] })).not.toBe(digest)
  })
})
