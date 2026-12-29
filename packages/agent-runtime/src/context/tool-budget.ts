import type { ProviderToolSpec, ToolTokenEstimator } from '../ports/provider'
import { estimateTokens } from './tokens'

/** 按模型的 function 工具信封计量完整定义。 */
export function estimateToolTokens(
  tools: readonly ProviderToolSpec[],
  modelEstimate?: ToolTokenEstimator
): number {
  if (tools.length === 0) return 0
  if (modelEstimate) {
    try {
      const estimated = modelEstimate(tools)
      if (Number.isFinite(estimated) && estimated > 0) return Math.ceil(estimated)
    } catch {
      // Unsupported model tokenizers fall back to the generic estimate.
    }
  }
  return estimateTokens(
    JSON.stringify(
      tools.map((tool) => ({
        type: 'function',
        function: { name: tool.name, description: tool.description, parameters: tool.parametersJson }
      }))
    )
  )
}

export function toolDirectoryBudget(estimatedInputBudget: number): number {
  return Math.floor(estimatedInputBudget * 0.01)
}

/** 保留所有绑定 Skill 的身份和读取入口，先收缩可选描述。 */
export function fitSkillDirectory(
  sections: readonly import('./types').ContextSection[],
  inputBudget: number
) {
  const target = toolDirectoryBudget(inputBudget)
  const cost = (items: readonly import('./types').ContextSection[]) =>
    estimateTokens(items.map((item) => `## ${item.id}\n${item.text}`).join('\n\n'))
  if (cost(sections) <= target) return [...sections]
  return sections.map((item) => ({
    ...item,
    text: '使用 skill.read_instructions 读取指令正文；使用 skill.read_reference 读取声明的参考。'
  }))
}
