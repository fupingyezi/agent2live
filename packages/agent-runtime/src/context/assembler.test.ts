import { describe, expect, it } from 'vitest'
import { hashCanonical } from '@agent2live/contracts'
import { assembleContext, estimateTokens } from './assembler'
import type { ContextProjection } from '../contracts'

const projection: ContextProjection = {
  id: 'test.projection',
  version: '1.0.0',
  project: ({ snapshot }) => {
    const value = snapshot as { draft: { title: string }; materials: Array<{ assetId: string }> }
    return [
      { id: 'draft', kind: 'summary', text: JSON.stringify(value.draft) },
      {
        id: 'materials',
        kind: 'sampled',
        text: `${value.materials.length} materials`,
        media: value.materials.map((material) => ({
          assetId: material.assetId,
          mimeType: 'image/png' as const
        }))
      }
    ]
  }
}

const media = {
  resolve: async (assetId: string) => ({
    assetId,
    mimeType: 'image/png' as const,
    data: Buffer.from(assetId),
    hash: hashCanonical(assetId)
  })
}

const snapshot = {
  draft: { title: '蓝发少女' },
  materials: Array.from({ length: 10 }, (_, index) => ({ assetId: `ast_${index}` }))
}

describe('estimateTokens', () => {
  it('is deterministic', () => {
    expect(estimateTokens('abcdef')).toBe(2)
    expect(estimateTokens('')).toBe(0)
  })
})

describe('assembleContext', () => {
  it('produces a stable context hash for the same snapshot', async () => {
    const input = {
      systemPolicy: '你是测试助手',
      projection,
      snapshot,
      steers: [],
      injected: [],
      history: [],
      budgetTokens: 100_000,
      media
    }
    const first = await assembleContext(input)
    const second = await assembleContext(input)
    expect(first.contextHash).toBe(second.contextHash)
    expect(first.truncations).toEqual([])
    expect(first.messages[0]).toMatchObject({ role: 'system', text: '你是测试助手' })
  })

  it('drops sampled media before failing when over budget', async () => {
    const result = await assembleContext({
      systemPolicy: 'sys',
      projection,
      snapshot,
      steers: [],
      injected: [],
      history: [],
      budgetTokens: 800 * 3 + 400,
      media
    })
    expect(result.truncations).toHaveLength(1)
    const section = projection.project({ snapshot, steers: [], injected: [] })[1]!
    const encoder = new TextEncoder()
    expect(result.truncations[0]).toEqual({
      sectionId: 'materials',
      reason: 'sampled_media_dropped',
      dropped: 7,
      beforeBytes: encoder.encode(JSON.stringify(section)).byteLength,
      afterBytes: encoder.encode(JSON.stringify({ ...section, media: section.media?.slice(0, 3) })).byteLength
    })
    const userMessage = result.messages[1]!
    expect(userMessage.images?.length).toBe(3)
  })

  it('throws CONTEXT_BUDGET_EXCEEDED when summaries alone exceed the budget', async () => {
    await expect(
      assembleContext({
        systemPolicy: 'sys',
        projection,
        snapshot,
        steers: [],
        injected: [],
        history: [],
        budgetTokens: 1,
        media
      })
    ).rejects.toMatchObject({ code: 'CONTEXT_BUDGET_EXCEEDED' })
  })

  it('merges steers and injected context into the user message', async () => {
    const result = await assembleContext({
      systemPolicy: 'sys',
      projection,
      snapshot,
      steers: ['重点看左手'],
      injected: ['用户刚锁定了图层 A'],
      history: [],
      budgetTokens: 100_000,
      media
    })
    const userText = result.messages[1]!.text
    expect(userText).toContain('重点看左手')
    expect(userText).toContain('用户刚锁定了图层 A')
  })
})
