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

describe('layer agent projection', () => {
  it('projects task, label and pinned constraints into the context', () => {
    const sections = live2dLayerOptimizeDefinition.projection!.project({
      steers: [],
      injected: [],
      snapshot: {
        projectVersionId: 'ver_1',
        documentId: 'doc_layers',
        documentKind: 'layers',
        intent: '修正边缘',
        task: '核对选区',
        label: 'visual analyst',
        targetLayerIds: ['l_face'],
        baseRowVersion: 2,
        baseContentHash: 'a'.repeat(64),
        pinnedConstraints: [
          {
            editRunId: 'edit_1',
            intent: '上一轮',
            targetLayerIds: ['l_face'],
            selectionMaskAssetId: null,
            summary: '保留发丝边界'
          }
        ]
      }
    })
    const task = sections.find((section) => section.id === 'task')?.text ?? ''
    expect(task).toContain('task=核对选区')
    expect(task).toContain('label=visual analyst')
    const pinned = sections.find((section) => section.id === 'pinned')?.text ?? ''
    expect(pinned).toContain('保留发丝边界')
    expect(pinned).toContain('edit_1')
  })
})
