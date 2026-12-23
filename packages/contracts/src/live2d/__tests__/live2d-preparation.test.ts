import { describe, expect, it } from 'vitest'
import {
  LIVE2D_BOARD_GENERATION_SCHEMA,
  LIVE2D_BOARD_PROMPT_SCHEMA,
  boardReferenceAssetsSchema,
  live2dBoardGenerateInputSchema,
  live2dBoardPromptInputSchema,
  live2dBoardPromptReplaceInputSchema,
  live2dBoardGenerationSchema,
  live2dBoardPromptSchema,
  targetRequirementsSchema
} from '../live2d-preparation'
import type { TargetRequirements } from '../live2d-preparation'

const TARGET: TargetRequirements = {
  schemaVersion: 'live2d-target-requirements/1',
  bodyRange: 'full_body',
  requireHands: true,
  requireFeet: false,
  expressions: [],
  mouthShapes: 'basic',
  motionRange: 'medium',
  background: 'transparent'
}

describe('Live2D target requirements', () => {
  it('fills defaults and accepts optional notes', () => {
    const parsed = targetRequirementsSchema.parse({
      schemaVersion: 'live2d-target-requirements/1',
      bodyRange: 'half_body',
      requireHands: false,
      requireFeet: false,
      notes: '腰以上半身'
    })
    expect(parsed).toEqual({
      schemaVersion: 'live2d-target-requirements/1',
      bodyRange: 'half_body',
      requireHands: false,
      requireFeet: false,
      expressions: [],
      mouthShapes: 'basic',
      motionRange: 'medium',
      background: 'transparent',
      notes: '腰以上半身'
    })
    expect(targetRequirementsSchema.parse(TARGET)).toEqual(TARGET)
  })

  it('rejects unknown keys, unknown enum values and over-long lists', () => {
    expect(() => targetRequirementsSchema.parse({ ...TARGET, extra: true })).toThrow()
    expect(() => targetRequirementsSchema.parse({ ...TARGET, bodyRange: 'quarter_body' })).toThrow()
    expect(() => targetRequirementsSchema.parse({ ...TARGET, schemaVersion: 'v2' })).toThrow()
    expect(() => targetRequirementsSchema.parse({ ...TARGET, requireHands: 'yes' })).toThrow()
    expect(() =>
      targetRequirementsSchema.parse({
        ...TARGET,
        expressions: Array.from({ length: 21 }, (_, index) => `exp-${index}`)
      })
    ).toThrow()
    expect(() => targetRequirementsSchema.parse({ ...TARGET, expressions: [''] })).toThrow()
    expect(() => targetRequirementsSchema.parse({ ...TARGET, expressions: ['a'.repeat(41)] })).toThrow()
    expect(() => targetRequirementsSchema.parse({ ...TARGET, notes: 'a'.repeat(2001) })).toThrow()
  })
})

describe('Live2D character board contracts', () => {
  it('accepts one complete prompt and rejects an empty prompt', () => {
    expect(LIVE2D_BOARD_PROMPT_SCHEMA).toBe('live2d-board-prompt/1')
    expect(
      live2dBoardPromptSchema.parse({
        schemaVersion: LIVE2D_BOARD_PROMPT_SCHEMA,
        prompt: '单角色正面主视图，透明背景，双手完整可见。'
      })
    ).toEqual({
      schemaVersion: LIVE2D_BOARD_PROMPT_SCHEMA,
      prompt: '单角色正面主视图，透明背景，双手完整可见。'
    })
    expect(() =>
      live2dBoardPromptSchema.parse({ schemaVersion: LIVE2D_BOARD_PROMPT_SCHEMA, prompt: '   ' })
    ).toThrow()
    expect(() =>
      live2dBoardPromptSchema.parse({
        schemaVersion: LIVE2D_BOARD_PROMPT_SCHEMA,
        prompt: 'a'.repeat(30_001)
      })
    ).toThrow()
  })

  it('accepts a generated board main image with reference assets and frozen prompt provenance', () => {
    expect(LIVE2D_BOARD_GENERATION_SCHEMA).toBe('live2d-board-generation/1')
    expect(
      live2dBoardGenerationSchema.parse({
        schemaVersion: LIVE2D_BOARD_GENERATION_SCHEMA,
        assetId: 'ast_board',
        width: 2048,
        height: 3072,
        boardReferenceAssets: [
          { assetId: 'ast_expression', role: 'expression', label: '表情参考 · 闭眼', expressionKey: '闭眼' },
          { assetId: 'ast_palette', role: 'palette', label: '配色参考' }
        ],
        promptHash: 'a'.repeat(64),
        generationSeq: 3,
        providerVersion: 'image-model-1'
      })
    ).toMatchObject({
      assetId: 'ast_board',
      generationSeq: 3,
      boardReferenceAssets: [
        { assetId: 'ast_expression', role: 'expression', expressionKey: '闭眼' },
        { assetId: 'ast_palette', role: 'palette' }
      ]
    })
    expect(
      live2dBoardGenerationSchema.parse({
        schemaVersion: LIVE2D_BOARD_GENERATION_SCHEMA,
        assetId: 'ast_board',
        width: 2048,
        height: 3072,
        promptHash: 'a'.repeat(64),
        generationSeq: 3,
        providerVersion: 'image-model-1'
      })
    ).toMatchObject({ assetId: 'ast_board', generationSeq: 3, boardReferenceAssets: [] })
    expect(() =>
      live2dBoardGenerationSchema.parse({
        schemaVersion: LIVE2D_BOARD_GENERATION_SCHEMA,
        assetId: 'ast_board',
        width: 2048,
        height: 3072,
        promptHash: 'a'.repeat(64),
        generationSeq: 0,
        providerVersion: 'image-model-1',
        extra: true
      })
    ).toThrow()
  })
})

describe('Live2D board input contracts', () => {
  it('validates board prompt creation, manual replacement and generation inputs', () => {
    expect(
      live2dBoardPromptInputSchema.parse({
        feedback: '让手露出来',
        model: { connectionId: 'conn_vision', modelId: 'vision-1' }
      })
    ).toEqual({
      feedback: '让手露出来',
      model: { connectionId: 'conn_vision', modelId: 'vision-1' }
    })
    expect(live2dBoardPromptReplaceInputSchema.parse({ prompt: '完整提示词' })).toEqual({
      prompt: '完整提示词'
    })
    expect(live2dBoardGenerateInputSchema.parse({ boardPromptHash: 'b'.repeat(64) })).toEqual({
      boardPromptHash: 'b'.repeat(64)
    })
    expect(() => live2dBoardPromptReplaceInputSchema.parse({ prompt: '  ' })).toThrow()
    expect(() => live2dBoardGenerateInputSchema.parse({ boardPromptHash: 'B'.repeat(64) })).toThrow()
  })
})

describe('Live2D board reference contracts', () => {
  it('accepts explicit empty references and external references without action metadata', () => {
    expect(
      live2dBoardGenerationSchema.parse({
        schemaVersion: LIVE2D_BOARD_GENERATION_SCHEMA,
        assetId: 'ast_board',
        width: 2048,
        height: 3072,
        boardReferenceAssets: [],
        promptHash: 'a'.repeat(64),
        generationSeq: 3,
        providerVersion: 'image-model-1'
      }).boardReferenceAssets
    ).toEqual([])
    expect(
      boardReferenceAssetsSchema.parse([
        { assetId: 'ast_ref', role: 'expression', label: '表情参考 · 闭眼', expressionKey: 'eyes.closed' },
        { assetId: 'ast_palette', role: 'palette', label: '配色参考' }
      ])
    ).toEqual([
      { assetId: 'ast_ref', role: 'expression', label: '表情参考 · 闭眼', expressionKey: 'eyes.closed' },
      { assetId: 'ast_palette', role: 'palette', label: '配色参考' }
    ])
  })
})
