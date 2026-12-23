import { describe, expect, it } from 'vitest'
import { promptSpecSchema } from '@agent2live/contracts'
import { deriveFullPrompt } from '../full-prompt'
import { specFixture } from '../../../../../tests/fixtures/spec'

describe('deriveFullPrompt', () => {
  it('derives a stable body from positive and negative blocks in order', () => {
    const spec = specFixture()
    spec.fullPrompt = ''
    spec.blocks = [...spec.blocks].reverse()
    const derived = deriveFullPrompt(spec)

    expect(derived.fullPrompt).toBe(
      '银白长发的蓝眼少女,正视半身；清爽的日系赛璐璐插画,干净线稿；淡蓝色渐变背景。 避免写实皮肤、照片质感、厚涂。'
    )
    expect(derived).not.toBe(spec)
    expect(spec.fullPrompt).toBe('')
    expect(deriveFullPrompt(derived).fullPrompt).toBe(derived.fullPrompt)
  })

  it('deduplicates normalized block text within positive and negative blocks', () => {
    const spec = specFixture()
    spec.fullPrompt = ''
    spec.blocks.push({
      ...spec.blocks[0]!,
      id: 'subject.duplicate',
      text: `  ${spec.blocks[0]!.text}  `
    })
    spec.negativeBlocks.push({ ...spec.negativeBlocks[0]!, id: 'negative.duplicate' })

    const derived = deriveFullPrompt(spec).fullPrompt
    expect(derived.match(/银白长发的蓝眼少女,正视半身/g)).toHaveLength(1)
    expect(derived.match(/写实皮肤、照片质感、厚涂/g)).toHaveLength(1)
  })

  it('keeps a handwritten body and trims surrounding whitespace', () => {
    const spec = specFixture()
    spec.fullPrompt = '  一段用户已经编辑好的完整提示词。  '
    expect(deriveFullPrompt(spec).fullPrompt).toBe('一段用户已经编辑好的完整提示词。')
  })

  it('returns an empty body when there are no positive blocks', () => {
    const empty = promptSpecSchema.parse({
      schemaVersion: 'prompt-spec/2',
      fullPrompt: '   ',
      lockAll: false,
      sourceRequirements: [],
      materialRefs: [],
      blocks: [],
      negativeBlocks: [],
      constraints: {
        canvas: { width: 1024, height: 1792 },
        background: 'transparent',
        aspect: 'portrait'
      }
    })
    expect(deriveFullPrompt(empty).fullPrompt).toBe('')
  })
})
