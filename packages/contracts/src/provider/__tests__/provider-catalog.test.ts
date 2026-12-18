import { describe, expect, it } from 'vitest'
import {
  FIXED_PROVIDER_PRESETS,
  fixedPresetForBaseUrl,
  providerConfigSchema,
  providerModelProfileSchema,
  providerModelProfilesSchema,
  providerModelsPreviewInputSchema
} from '../provider-catalog'
import { providerBaseUrlSchema } from '../provider-shared'

const CHAT = {
  schemaVersion: 'provider-capabilities/1' as const,
  chat: { maxImages: 6, maxPromptChars: 20_000, supportsVision: true }
}
const IMAGE = {
  schemaVersion: 'provider-capabilities/1' as const,
  image: {
    maxReferenceImages: 4,
    maxPromptChars: 20_000,
    supportsNegativePrompt: false,
    supportsWeightSyntax: false,
    supportsSeed: true,
    maxCount: 4,
    sizes: ['1024x1024']
  }
}

describe('provider catalog', () => {
  it('exposes the six fixed presets (plus custom) with built-in models', () => {
    expect(FIXED_PROVIDER_PRESETS.map((preset) => preset.id)).toEqual([
      'deepseek-chat',
      'zhipu-vision',
      'volcengine-ark',
      'kimi-chat',
      'qwen-chat',
      'minimax-chat'
    ])
    expect(fixedPresetForBaseUrl('https://api.deepseek.com/v1/')?.id).toBe('deepseek-chat')
    expect(fixedPresetForBaseUrl('https://ark.cn-beijing.volces.com/api/v3')?.id).toBe('volcengine-ark')
    expect(fixedPresetForBaseUrl('https://api.moonshot.cn/v1')?.id).toBe('kimi-chat')
    expect(fixedPresetForBaseUrl('https://dashscope.aliyuncs.com/compatible-mode/v1')?.id).toBe('qwen-chat')
    expect(fixedPresetForBaseUrl('https://api.minimaxi.com/v1')?.id).toBe('minimax-chat')
    expect(fixedPresetForBaseUrl('https://example.com/v1')).toBeNull()
    for (const preset of FIXED_PROVIDER_PRESETS) {
      expect(preset.presetModels.length).toBeGreaterThan(0)
    }
  })

  it('gives DeepSeek models capability defaults that match the provider contract', () => {
    const deepseek = FIXED_PROVIDER_PRESETS.find((preset) => preset.id === 'deepseek-chat')!
    for (const model of deepseek.presetModels) {
      expect(model.capabilities.chat).toMatchObject({
        // 当前官方 max_tokens 上限；Agent 的请求预算由定义或运行时默认值另行收敛。
        maxOutputTokens: 393_216,
        contextWindowTokens: 1_000_000
      })
      expect(model.capabilities.chat).not.toHaveProperty('supportsStructuredOutputs')
      expect(model.capabilities.chat).not.toHaveProperty('supportsPromptCache')
    }
  })

  it('exposes the documented Seedream size families per Ark image model', () => {
    const ark = FIXED_PROVIDER_PRESETS.find((preset) => preset.id === 'volcengine-ark')!
    const imageModels = ark.presetModels.filter((model) => model.kind === 'image')
    const sizes = (id: string): string[] =>
      imageModels.find((model) => model.id === id)!.capabilities.image!.sizes

    expect(sizes('doubao-seedream-5-5-261028')).toEqual(
      expect.arrayContaining(['1K', '1.5K', '2K', '2816x1584'])
    )
    expect(sizes('doubao-seedream-5-5-261028')).not.toContain('4K')
    expect(sizes('doubao-seedream-5-0-260128')).toEqual(
      expect.arrayContaining(['2K', '3K', '4K', '5504x3040'])
    )
    expect(sizes('doubao-seedream-4-5-251128')).toEqual(expect.arrayContaining(['2K', '4K']))
    expect(sizes('doubao-seedream-4-0-20260415')).toEqual(
      expect.arrayContaining(['1K', '2K', '4K', '720x1280'])
    )
  })

  it('validates model profiles against their kind', () => {
    expect(
      providerModelProfileSchema.parse({
        id: 'doubao-seed-1-6',
        name: 'Doubao Seed',
        kind: 'chat',
        adapter: 'openai-compatible',
        capabilities: CHAT
      })
    ).toMatchObject({ kind: 'chat' })
    expect(() =>
      providerModelProfileSchema.parse({
        id: 'bad-chat',
        name: null,
        kind: 'chat',
        adapter: 'openai-compatible',
        capabilities: IMAGE
      })
    ).toThrow()
    expect(() =>
      providerModelProfileSchema.parse({
        id: 'bad-image',
        name: null,
        kind: 'image',
        adapter: 'openai-compatible',
        capabilities: IMAGE
      })
    ).toThrow()
    expect(
      providerModelProfileSchema.parse({
        id: 'doubao-seedream',
        name: null,
        kind: 'image',
        adapter: 'seedream',
        capabilities: IMAGE
      })
    ).toMatchObject({ adapter: 'seedream' })
  })

  it('rejects duplicate model ids and parses config', () => {
    expect(() =>
      providerModelProfilesSchema.parse([
        { id: 'same', name: null, kind: 'chat', adapter: 'openai-compatible', capabilities: CHAT },
        { id: 'same', name: null, kind: 'chat', adapter: 'openai-compatible', capabilities: CHAT }
      ])
    ).toThrow()
    expect(
      providerConfigSchema.parse({
        schemaVersion: 'provider-config/1',
        models: [{ id: 'chat-1', name: null, kind: 'chat', adapter: 'openai-compatible', capabilities: CHAT }]
      })
    ).toMatchObject({ modelsRefreshedAt: null })
  })

  it('rejects invalid custom preview protocol combinations', () => {
    const secretRef = 'sec_01J00000000000000000000000'
    expect(
      providerModelsPreviewInputSchema.parse({
        target: 'custom',
        kind: 'chat',
        adapter: 'openai-compatible',
        baseUrl: 'https://example.com/v1',
        secretRef
      })
    ).toMatchObject({ target: 'custom' })
    expect(() =>
      providerModelsPreviewInputSchema.parse({
        target: 'custom',
        kind: 'chat',
        adapter: 'seedream',
        baseUrl: 'https://example.com/v1',
        secretRef
      })
    ).toThrow()
    expect(() =>
      providerModelsPreviewInputSchema.parse({
        target: 'custom',
        kind: 'image',
        adapter: 'openai-compatible',
        baseUrl: 'https://example.com/v1',
        secretRef
      })
    ).toThrow()
  })

  it('rejects every private or link-local provider host representation', () => {
    for (const baseUrl of [
      'https://169.254.1.1/v1',
      'https://0.0.0.0/v1',
      'https://100.64.0.1/v1',
      'https://127.0.0.2/v1',
      'https://[::ffff:192.168.1.1]/v1',
      'https://[fe80::1]/v1',
      'https://[ff00::1]/v1'
    ]) {
      expect(() => providerBaseUrlSchema.parse(baseUrl), baseUrl).toThrow()
    }
    expect(providerBaseUrlSchema.parse('http://127.0.0.1:11434/v1')).toBe('http://127.0.0.1:11434/v1')
    expect(providerBaseUrlSchema.parse('https://api.example.com/v1')).toBe('https://api.example.com/v1')
  })
})

describe('preset chat context windows', () => {
  it('declares a real context window for every preset chat model', () => {
    for (const preset of FIXED_PROVIDER_PRESETS) {
      for (const model of preset.presetModels.filter((item) => item.kind === 'chat')) {
        const window = model.capabilities.chat?.contextWindowTokens
        expect(window, `${preset.id}/${model.id}`).toBeTypeOf('number')
        expect(window, `${preset.id}/${model.id}`).toBeGreaterThan(0)
      }
    }
  })
})
