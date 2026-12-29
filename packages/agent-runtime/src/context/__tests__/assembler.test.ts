import { describe, expect, it } from 'vitest'
import { hashCanonical } from '@agent2live/contracts'
import { z } from 'zod'
import { assembleContext, createProjectionCache, estimateTokens } from '../assembler'
import type { ContextProjection } from '../types'
import { compileOutputContract } from '../../output/contract'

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
      systemPrompt: '你是测试助手',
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
      systemPrompt: 'sys',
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

  it('hashes the materialized media selection and image content', async () => {
    const projection: ContextProjection = {
      id: 'media.projection',
      version: '1',
      project: () => [
        {
          id: 'materials',
          kind: 'sampled',
          text: 'materials',
          media: [
            { assetId: 'ast_1', mimeType: 'image/png' },
            { assetId: 'ast_2', mimeType: 'image/png' }
          ]
        }
      ]
    }
    const assemble = (contentHash: string, budgetTokens: number) =>
      assembleContext({
        systemPrompt: 'sys',
        projection,
        snapshot: {},
        steers: [],
        injected: [],
        history: [],
        budgetTokens,
        media: {
          async resolve(assetId) {
            return {
              assetId,
              mimeType: 'image/png',
              data: Buffer.from(contentHash),
              hash: contentHash
            }
          }
        }
      })

    const first = await assemble('a'.repeat(64), 4_000)
    const changedMedia = await assemble('b'.repeat(64), 4_000)
    const truncated = await assemble('a'.repeat(64), 900)

    expect(changedMedia.contextHash).not.toBe(first.contextHash)
    expect(truncated.contextHash).not.toBe(first.contextHash)
    expect(first.messages[1]!.images).toHaveLength(2)
    expect(truncated.messages[1]!.images).toHaveLength(1)
  })

  it('drops runtime media that no longer resolves instead of failing the step', async () => {
    const assembled = await assembleContext({
      systemPrompt: 'sys',
      projection: null,
      snapshot: {},
      steers: [],
      injected: [],
      history: [],
      budgetTokens: 16_000,
      media: {
        async resolve(assetId) {
          if (assetId === 'ast_gone') throw new Error('missing asset')
          return {
            assetId,
            mimeType: 'image/png',
            data: Buffer.from(assetId),
            hash: hashCanonical(assetId)
          }
        }
      },
      runtimeMedia: {
        id: 'tool-output-media',
        kind: 'sampled',
        text: 'latest tool images',
        media: [
          { assetId: 'ast_gone', mimeType: 'image/png' },
          { assetId: 'ast_ok', mimeType: 'image/png' }
        ]
      }
    })
    expect(assembled.messages[1]!.images?.map((image) => image.assetId)).toEqual(['ast_ok'])
    expect(assembled.truncations).toEqual([
      expect.objectContaining({
        sectionId: 'tool-output-media',
        reason: 'sampled_media_dropped',
        dropped: 1
      })
    ])
  })

  it('still fails when a projected image cannot be resolved', async () => {
    await expect(
      assembleContext({
        systemPrompt: 'sys',
        projection,
        snapshot,
        steers: [],
        injected: [],
        history: [],
        budgetTokens: 64_000,
        media: {
          async resolve() {
            throw new Error('missing asset')
          }
        }
      })
    ).rejects.toThrow('missing asset')
  })

  it('throws CONTEXT_BUDGET_EXCEEDED when summaries alone exceed the budget', async () => {
    await expect(
      assembleContext({
        systemPrompt: 'sys',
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

  it('renders skill sections after projection sections and hashes their text', async () => {
    const base = {
      systemPrompt: 'sys',
      projection,
      snapshot,
      steers: [],
      injected: [],
      history: [],
      budgetTokens: 100_000,
      media
    }
    const withoutSkills = await assembleContext(base)
    const skillSection = { id: 'skill:layer-helper@1.0.0', kind: 'summary' as const, text: '# 图层助手' }
    const withSkills = await assembleContext({
      ...base,
      skillSections: [skillSection]
    })
    const userText = withSkills.messages[1]!.text
    expect(userText).toContain('## skill:layer-helper@1.0.0\n# 图层助手')
    expect(userText.indexOf('# 图层助手')).toBeGreaterThan(userText.indexOf('蓝发少女'))
    expect(withSkills.contextHash).not.toBe(withoutSkills.contextHash)
  })

  it('appends and hashes the model output contract after all projected sections', async () => {
    const outputContract = compileOutputContract(
      z.object({ answer: z.number().int(), evidence: z.array(z.object({ assetId: z.string() })) }).strict(),
      'test-output/1'
    )
    const base = {
      systemPrompt: 'sys',
      projection,
      snapshot,
      steers: [],
      injected: [],
      history: [],
      budgetTokens: 100_000,
      media
    }
    const withoutContract = await assembleContext(base)
    const withContract = await assembleContext({ ...base, outputContract })
    expect(withContract.messages[1]!.text).toContain('## output-contract')
    expect(withContract.messages[1]!.text).toContain('"assetId"')
    expect(withContract.messages[1]!.text.indexOf('output-contract')).toBeGreaterThan(
      withContract.messages[1]!.text.indexOf('蓝发少女')
    )
    expect(withContract.contextHash).not.toBe(withoutContract.contextHash)
  })

  it('drops sampled media before failing budget while keeping skill text intact', async () => {
    const skillSection = { id: 'skill:layer-helper@1.0.0', kind: 'summary' as const, text: '技能摘要' }
    const result = await assembleContext({
      systemPrompt: 'sys',
      projection,
      snapshot,
      steers: [],
      injected: [],
      history: [],
      budgetTokens: 800 * 3 + 400,
      media,
      skillSections: [skillSection]
    })
    expect(result.truncations).toHaveLength(1)
    expect(result.truncations[0]!.dropped).toBe(7)
    const userMessage = result.messages[1]!
    expect(userMessage.images?.length).toBe(3)
    expect(userMessage.text).toContain('技能摘要')
  })

  it('fails instead of truncating oversized skill sections', async () => {
    await expect(
      assembleContext({
        systemPrompt: 'sys',
        projection,
        snapshot,
        steers: [],
        injected: [],
        history: [],
        budgetTokens: 3,
        media,
        skillSections: [{ id: 'skill:layer-helper@1.0.0', kind: 'summary', text: '技能摘要'.repeat(10) }]
      })
    ).rejects.toMatchObject({ code: 'CONTEXT_BUDGET_EXCEEDED' })
  })

  it('merges steers and injected context into the user message', async () => {
    const result = await assembleContext({
      systemPrompt: 'sys',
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

describe('projection cache', () => {
  it('reuses sections by snapshot identity and step inputs', () => {
    let calls = 0
    const cached: ContextProjection = {
      id: 'test.cached',
      version: '1.0.0',
      project: () => {
        calls += 1
        return []
      }
    }
    const cache = createProjectionCache()
    const snapshot = { draft: { title: 'a' } }

    cache.sections(cached, snapshot, [], [])
    cache.sections(cached, snapshot, [], [])
    expect(calls).toBe(1)

    cache.sections(cached, snapshot, ['steer'], [])
    expect(calls).toBe(2)

    cache.sections(cached, { draft: { title: 'b' } }, [], [])
    expect(calls).toBe(3)
  })
})

describe('assembleContext media estimation', () => {
  it('estimates media tokens from resolved image dimensions', async () => {
    const result = await assembleContext({
      systemPrompt: 'sys',
      projection,
      snapshot,
      steers: [],
      injected: [],
      history: [],
      budgetTokens: 16_000,
      media: {
        async resolve(assetId) {
          return {
            assetId,
            mimeType: 'image/png' as const,
            data: Buffer.from(assetId),
            hash: hashCanonical(assetId),
            width: 2000,
            height: 2000
          }
        }
      }
    })
    expect(result.truncations).toEqual([
      expect.objectContaining({
        sectionId: 'materials',
        reason: 'sampled_media_dropped',
        dropped: 8
      })
    ])
    expect(result.messages[1]!.images).toHaveLength(2)
  })
})

it('attributes memory sections and reports potential duplicate history without charging twice', async () => {
  const result = await assembleContext({
    systemPrompt: 'sys',
    projection: {
      id: 'memory',
      version: '1',
      project: () => [
        { id: 'long-term-memory', kind: 'summary', text: '- likes tea', diagnostic: { records: 1 } },
        {
          id: 'recent-messages',
          kind: 'summary',
          text: '- user: exact prior turn',
          diagnostic: { records: 1, historyItems: [{ role: 'user', text: 'exact prior turn' }] }
        }
      ]
    },
    snapshot: {},
    steers: [],
    injected: [],
    history: [{ role: 'user', text: 'exact prior turn' }],
    budgetTokens: 5000,
    media
  })
  expect(result.accounting?.sections).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: 'long-term-memory', records: 1, estimatedTokens: expect.any(Number) }),
      expect.objectContaining({ id: 'recent-messages', records: 1, potentialHistoryOverlap: 1 })
    ])
  )
  const { systemTokens, userTokens, historyTokens, mediaTokens, toolTokens } = result.accounting!
  expect(systemTokens + userTokens + historyTokens + mediaTokens + toolTokens).toBe(result.estimatedTokens)
  expect(JSON.stringify(result.accounting)).not.toContain('exact prior turn')
})
