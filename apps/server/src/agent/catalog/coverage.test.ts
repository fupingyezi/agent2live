import { describe, expect, it } from 'vitest'
import type { AgentDefinition } from '@agent2live/agent-runtime'
import { live2dAgentDefinitions } from '../../live2d/agent-definitions'
import { live2dLayerAgentDefinitions } from '../../live2d/layers/agent-definitions'
import { live2dRigAgentDefinitions } from '../../live2d/rig/agent-definitions'
import { artworkAgentDefinitions } from '../../domains/artwork'
import { live2dPreparationAgentDefinitions } from '../../live2d/preparation/agent-definitions'
import { coreAgentDefinitions } from './index'

/**
 * 已导出但从未注册的定义：注册表不引用它，任何入口都跑不到。
 * 这份清单只允许缩短；新增项说明有人写了定义却没登记，应当直接修掉而不是加进来。
 */
const KNOWN_ORPHANS = new Set<string>()

function keyOf(definition: AgentDefinition): string {
  return `${definition.id}@${definition.version}`
}

/**
 * 定义来源按「一个文件一份清单」列出：新增定义文件必须加进这里，否则覆盖检查看不到它。
 * 文件命名只有 `agent-definitions.ts` 一种，域级清单只汇总域内各功能区的清单。
 */
const DEFINITION_SOURCES: ReadonlyArray<{ file: string; definitions: readonly AgentDefinition[] }> = [
  { file: 'agent/agent-definitions', definitions: coreAgentDefinitions },
  { file: 'domains/artwork/agent/agent-definitions', definitions: artworkAgentDefinitions },
  { file: 'live2d/layers/agent-definitions', definitions: live2dLayerAgentDefinitions },
  { file: 'live2d/rig/agent-definitions', definitions: live2dRigAgentDefinitions },
  { file: 'live2d/preparation/agent-definitions', definitions: live2dPreparationAgentDefinitions }
]

describe('agent catalog coverage', () => {
  const registered = new Set(
    [...coreAgentDefinitions, ...artworkAgentDefinitions, ...live2dAgentDefinitions].map((definition) =>
      keyOf(definition)
    )
  )

  it('registers every exported definition, except the declared orphans', () => {
    const unregistered: string[] = []
    for (const source of DEFINITION_SOURCES) {
      for (const definition of source.definitions) {
        const key = keyOf(definition)
        if (!registered.has(key) && !KNOWN_ORPHANS.has(key)) unregistered.push(`${key} (${source.file})`)
      }
    }
    expect(unregistered).toEqual([])
  })

  it('keeps the orphan list honest: every entry must really be unregistered', () => {
    for (const orphan of KNOWN_ORPHANS) {
      expect(registered.has(orphan)).toBe(false)
    }
  })

  it('registers each definition once', () => {
    const keys = [...coreAgentDefinitions, ...artworkAgentDefinitions, ...live2dAgentDefinitions].map(
      (definition) => keyOf(definition)
    )
    expect(new Set(keys).size).toBe(keys.length)
  })
})
