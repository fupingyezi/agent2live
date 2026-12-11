import type { BuiltinAgentDto } from '@agent2live/contracts'

/**
 * 明确提供给桌宠阶段的系统智能体。
 *
 * 工作台内部 Agent 不进入此目录。新增条目必须经过产品发布清单评审，
 * 不能从 Harness 的定义集合自动投影。
 */
export const PET_BUILTIN_AGENTS = [
  {
    id: 'pet-companion',
    source: 'builtin',
    name: '桌宠助手',
    description: '使用当前默认模型与已授权的桌宠资源完成日常对话和轻量任务。',
    model: null,
    readOnly: true
  }
] as const satisfies readonly BuiltinAgentDto[]
