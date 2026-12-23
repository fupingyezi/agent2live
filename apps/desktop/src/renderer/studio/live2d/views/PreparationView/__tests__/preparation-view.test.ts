import { describe, expect, it } from 'vitest'
import {
  boardPromptDiff,
  boardPromptSections,
  boardPromptStats,
  live2dPreparationCta,
  live2dPreparationPromptIsStale,
  readLive2DPreparationV2
} from '../preparation-view'

describe('Live2D preparation V2 view', () => {
  it('reads no prompt as an empty writable preparation', () => {
    const view = readLive2DPreparationV2({
      source: { kind: 'art_version', assetId: 'asset_source', artVersionId: 'art_1', promptVersionId: 'pv_1' }
    })

    expect(view.boardPrompt).toBeNull()
    expect(view.boardArtAssetId).toBeNull()
    expect(live2dPreparationCta(view)).toBe('write_prompt')
  })

  it('uses the current applied prompt as the only board prompt', () => {
    const view = readLive2DPreparationV2({
      boardPrompt: '完整角色板提示词',
      boardPromptHash: 'a'.repeat(64),
      boardArtAssetId: null
    })

    expect(view.boardPrompt).toBe('完整角色板提示词')
    expect(view.boardPromptHash).toBe('a'.repeat(64))
    expect(live2dPreparationCta(view)).toBe('generate_board')
  })

  it('prioritizes transient agent and proposal states in the primary action', () => {
    const noPrompt = readLive2DPreparationV2({})
    const withPrompt = readLive2DPreparationV2({
      boardPrompt: '完整角色板提示词',
      boardPromptHash: 'a'.repeat(64)
    })

    expect(live2dPreparationCta(noPrompt, { promptRunning: true })).toBe('prompt_running')
    expect(live2dPreparationCta(noPrompt, { promptProposalReady: true })).toBe('apply_prompt')
    expect(live2dPreparationCta(withPrompt, { boardCandidateReady: true })).toBe('accept_board')
    expect(live2dPreparationCta(withPrompt, { boardRunning: true })).toBe('board_running')
  })

  it('keeps an old-prompt board available for layering while marking it stale', () => {
    const view = readLive2DPreparationV2({
      boardPrompt: '新的角色板提示词',
      boardPromptHash: 'b'.repeat(64),
      boardArtAssetId: 'asset_board',
      boardPromptHashAtGeneration: 'a'.repeat(64),
      boardGenerationCount: 3
    })

    expect(live2dPreparationPromptIsStale(view)).toBe(true)
    expect(live2dPreparationCta(view)).toBe('enter_layers')
  })

  it('reads a current board generated from the active prompt', () => {
    const view = readLive2DPreparationV2({
      boardPrompt: '当前角色板提示词',
      boardPromptHash: 'a'.repeat(64),
      boardArtAssetId: 'asset_board',
      boardPromptHashAtGeneration: 'a'.repeat(64),
      boardGenerationCount: 2,
      ready: true
    })

    expect(live2dPreparationPromptIsStale(view)).toBe(false)
    expect(live2dPreparationCta(view)).toBe('enter_layers')
  })

  it('reads accepted board reference assets and ignores malformed values', () => {
    const view = readLive2DPreparationV2({
      boardArtAssetId: 'asset_board',
      boardReferenceAssets: [
        { assetId: 'asset_expression', role: 'expression', label: '表情参考 · 闭眼', expressionKey: '闭眼' },
        { assetId: 'asset_palette', role: 'palette', label: '配色参考' }
      ]
    })
    expect(view.boardReferenceAssets).toEqual([
      { assetId: 'asset_expression', role: 'expression', label: '表情参考 · 闭眼', expressionKey: '闭眼' },
      { assetId: 'asset_palette', role: 'palette', label: '配色参考' }
    ])
    expect(readLive2DPreparationV2({ boardReferenceAssets: [{ role: 'bad' }] }).boardReferenceAssets).toEqual(
      []
    )
  })
})

describe('readLive2DPreparationV2 board art key', () => {
  it('reads only the board art key and ignores the retired legacy key', () => {
    expect(readLive2DPreparationV2({ layerReadyArtAssetId: 'asset_legacy' })).toMatchObject({
      boardArtAssetId: null,
      ready: false
    })
    expect(readLive2DPreparationV2({ boardArtAssetId: '' }).boardArtAssetId).toBeNull()
    expect(
      readLive2DPreparationV2({ boardArtAssetId: 'asset_board', layerReadyArtAssetId: 'asset_legacy' })
        .boardArtAssetId
    ).toBe('asset_board')
    expect(readLive2DPreparationV2({ boardArtAssetId: 'asset_board' }).ready).toBe(true)
  })
})

describe('boardPromptSections', () => {
  it('groups bracketed headings with the paragraph that follows them', () => {
    expect(boardPromptSections('【角色与气质】\n银白长发。\n\n【画面构成】\n正面全身。')).toEqual([
      { title: '角色与气质', text: '银白长发。' },
      { title: '画面构成', text: '正面全身。' }
    ])
  })

  it('keeps untitled paragraphs and drops headings without body text', () => {
    expect(boardPromptSections('第一段\n\n第二段\n\n【空标题】')).toEqual([
      { title: null, text: '第一段' },
      { title: null, text: '第二段' }
    ])
    expect(boardPromptSections(null)).toEqual([])
  })

  it('counts visible sections and ignores layout whitespace in characters', () => {
    expect(boardPromptStats('【角色】\n银白 长发。\n\n【画面】\n全身。')).toEqual({
      chars: 16,
      sections: 2
    })
  })
})

describe('boardPromptDiff', () => {
  it('pairs changed sections as a removal followed by an addition', () => {
    const diff = boardPromptDiff(
      '【画面构成】\n双手藏在袖子里。\n\n【发丝】\n银白长发。',
      '【画面构成】\n双手完整露出。\n\n【发丝】\n银白长发。'
    )

    expect(diff.removedCount).toBe(1)
    expect(diff.addedCount).toBe(1)
    expect(diff.unchangedCount).toBe(1)
    expect(diff.blocks).toEqual([
      { kind: 'removed', title: '画面构成', text: '双手藏在袖子里。' },
      { kind: 'added', title: '画面构成', text: '双手完整露出。' }
    ])
  })

  it('treats every paragraph as added when there is no current prompt', () => {
    const diff = boardPromptDiff(null, '第一段。\n\n第二段。')

    expect(diff.blocks.map((block) => block.kind)).toEqual(['added', 'added'])
    expect(diff.unchangedCount).toBe(0)
  })

  it('reports sections only present in the current prompt as removed', () => {
    const diff = boardPromptDiff('【旧节】\n旧文。', '【新节】\n新文。')

    expect(diff.blocks).toEqual([
      { kind: 'added', title: '新节', text: '新文。' },
      { kind: 'removed', title: '旧节', text: '旧文。' }
    ])
  })
})

describe('readLive2DPreparationV2 compatibility', () => {
  it('reads old preparation states without facial metadata fields', () => {
    const view = readLive2DPreparationV2({
      boardPrompt: '旧提示词',
      boardPromptHash: 'a'.repeat(64),
      boardArtAssetId: 'asset_board',
      boardReferenceAssets: [
        { assetId: 'asset_ref', role: 'expression', label: '表情参考 · 闭眼', expressionKey: '闭眼' }
      ],
      boardGenerationCount: 1
    })
    expect(view).toMatchObject({
      boardPrompt: '旧提示词',
      boardArtAssetId: 'asset_board',
      boardArtContentHash: null,
      boardExpressionFailures: [],
      target: null
    })
    expect(view.boardReferenceAssets).toHaveLength(1)
    expect(view.boardReferenceAssets[0]?.expressionMeta).toBeUndefined()
  })
})
