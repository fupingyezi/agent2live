import { describe, expect, it } from 'vitest'
import type { AgentRunRecord } from '../../ports/store'
import type { PersistedAgentEvent } from '../../events/types'
import { collectSessionImages, selectSessionImages, stripHistoricalImages } from '../session-images'

function run(): AgentRunRecord {
  return {
    id: 'arun_1',
    sessionId: 'ases_1',
    parentRunId: null,
    parentSessionId: null,
    causedByRunId: null,
    depth: 0,
    definitionId: 'live2d.layers.optimize',
    definitionVersion: '1.0.0',
    scope: { kind: 'live2dDocument', id: 'doc_1' },
    status: 'completed',
    inputHash: 'a'.repeat(64),
    context: { intent: '提高眼睛高光', targetLayerIds: ['eye'] },
    baseHashes: {},
    provider: { connectionId: 'conn_1', modelId: 'model_1' },
    output: {
      kind: 'proposal',
      proposalSchema: 'live2d-layer-agent-proposal/1',
      proposalHash: 'b'.repeat(64),
      payload: {
        intent: '提高眼睛高光',
        operations: [
          {
            type: 'replace_layer_pixels',
            layerId: 'eye',
            assetId: 'ast_eye_pixels',
            previewAssetId: 'ast_eye_preview',
            width: 10,
            height: 10
          }
        ],
        evidence: { summary: '眼睛高光提亮', previewAssetIds: [] }
      }
    },
    errorCode: null,
    createdAt: 10,
    finishedAt: 20
  }
}

function event(
  seq: number,
  kind: PersistedAgentEvent['kind'],
  payload: Record<string, unknown>
): PersistedAgentEvent {
  return {
    schemaVersion: 'agent-chunk/2',
    surfaceOp: 'none',
    eventId: `aevt_${String(seq)}`,
    runId: 'arun_1',
    parentRunId: null,
    seq,
    emittedAt: 10 + seq,
    eventHash: 'c'.repeat(64),
    kind,
    payload
  }
}

describe('collectSessionImages', () => {
  it('indexes user, before/after and generated images without media bytes', () => {
    const images = collectSessionImages(
      [run()],
      [
        event(1, 'user.message', {
          kind: 'user.message',
          message: {
            text: '参考这张高光图',
            images: [
              {
                assetId: 'ast_user_reference',
                mimeType: 'image/png',
                hash: 'd'.repeat(64)
              }
            ]
          },
          source: 'input',
          contextHash: 'e'.repeat(64)
        }),
        event(2, 'tool.result', {
          kind: 'tool.result',
          callId: 'call_preview',
          result: {
            beforeAssetId: 'ast_eye_before',
            afterAssetId: 'ast_eye_after'
          }
        })
      ]
    )

    expect(images.map((image) => image.assetId)).toEqual([
      'ast_user_reference',
      'ast_eye_before',
      'ast_eye_after',
      'ast_eye_pixels',
      'ast_eye_preview'
    ])
    expect(images.every((image) => !('data' in image))).toBe(true)
  })
})

describe('selectSessionImages', () => {
  const images = [
    {
      sessionId: 'ases_1',
      assetId: 'ast_eye_after',
      runId: 'arun_1',
      kind: 'after' as const,
      description: '眼睛高光修改后预览',
      layerIds: ['eye'],
      createdAt: 10
    },
    {
      sessionId: 'ases_1',
      assetId: 'ast_hair_after',
      runId: 'arun_2',
      kind: 'after' as const,
      description: '头发提亮后预览',
      layerIds: ['hair'],
      createdAt: 20
    }
  ]

  it('prioritizes an explicitly referenced asset id', () => {
    expect(
      selectSessionImages({
        images,
        intent: '参考 ast_eye_after 再调一次',
        targetLayerIds: ['eye'],
        imageBudgetTokens: 8_000
      }).map((image) => image.assetId)
    ).toEqual(['ast_eye_after'])
  })

  it('does not treat a shorter asset id as explicit inside a longer id', () => {
    const longer = [
      ...images,
      {
        sessionId: 'ases_1',
        assetId: 'ast_hair_after_10',
        runId: 'arun_3',
        kind: 'after' as const,
        description: '头发高光修改后预览',
        layerIds: ['hair'],
        createdAt: 30
      }
    ]

    expect(
      selectSessionImages({
        images: longer,
        intent: '参考 ast_hair_after_10 再调一次',
        targetLayerIds: [],
        imageBudgetTokens: 8_000
      }).map((image) => image.assetId)
    ).toEqual(['ast_hair_after_10'])
  })

  it('injects no image without positive description or layer evidence', () => {
    expect(
      selectSessionImages({
        images,
        intent: '把脸型收窄一点',
        targetLayerIds: ['face'],
        imageBudgetTokens: 8_000
      })
    ).toEqual([])
  })

  it('uses all matching images that fit the dynamic image budget', () => {
    expect(
      selectSessionImages({
        images,
        intent: '对比眼睛和头发的前后变化',
        targetLayerIds: ['eye', 'hair'],
        imageBudgetTokens: 8_000
      })
    ).toHaveLength(2)
    expect(
      selectSessionImages({
        images,
        intent: '对比眼睛和头发的前后变化',
        targetLayerIds: ['eye', 'hair'],
        imageBudgetTokens: 800
      })
    ).toHaveLength(1)
  })
})

describe('stripHistoricalImages', () => {
  it('removes image bytes and leaves stable asset references in text', () => {
    const image = {
      sessionId: 'ases_1',
      assetId: 'ast_eye_after',
      runId: 'arun_1',
      kind: 'after' as const,
      description: '眼睛高光修改后预览',
      layerIds: ['eye'],
      createdAt: 10
    }
    const [message] = stripHistoricalImages(
      [
        {
          role: 'user',
          text: '参考这张',
          images: [
            {
              assetId: image.assetId,
              mimeType: 'image/png',
              hash: 'd'.repeat(64),
              data: Buffer.from('image')
            }
          ]
        }
      ],
      [image]
    )
    expect(message?.images).toBeUndefined()
    expect(message?.text).toContain('imageRef=ast_eye_after')
    expect(message?.text).toContain('眼睛高光修改后预览')
  })
})
