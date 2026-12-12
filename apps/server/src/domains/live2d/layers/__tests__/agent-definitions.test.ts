import { describe, expect, it } from 'vitest'
import {
  live2dLayerAnalyzeDefinition,
  live2dLayerOptimizeDefinition,
  live2dLayerScriptDefinition,
  live2dLayerVerifyDefinition
} from '../agent-definitions'

describe('layer agent prompts', () => {
  it('requires a user-facing summary in the coordinator output', () => {
    expect(live2dLayerOptimizeDefinition.systemPolicy).toContain('Simplified Chinese (zh-CN)')
    expect(live2dLayerOptimizeDefinition.systemPolicy).toContain('evidence.summary')
  })

  it('reserves enough output for the coordinator and script author to finish structured work', () => {
    expect(live2dLayerOptimizeDefinition.limits.maxOutputTokens).toBe(65_536)
    expect(live2dLayerScriptDefinition.limits.maxOutputTokens).toBe(131_072)
    expect(live2dLayerAnalyzeDefinition.limits.maxOutputTokens).toBe(32_768)
    expect(live2dLayerVerifyDefinition.limits.maxOutputTokens).toBe(32_768)
  })
})
