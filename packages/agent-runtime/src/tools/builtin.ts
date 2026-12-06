/** 绑定 Skill 时才注册的两个读取工具：定义里的白名单常直接引用它们的 id。 */
export const SKILL_READ_REFERENCE_TOOL_ID = 'skill.read_reference'
export const SKILL_READ_INSTRUCTIONS_TOOL_ID = 'skill.read_instructions'

/**
 * 运行时按条件注册的内置工具 id：定义白名单可以引用，但它们不在宿主工具表里，
 * 由 Harness 在 run 启动时按依赖补齐。注册期校验据此区分"工具不存在"与"工具按条件提供"。
 */
export const HARNESS_BUILTIN_TOOL_IDS = [
  /** 有 artifact 存储时注册。 */
  'artifact.read',
  /** maxToolCalls > 0 时自动注入，定义白名单不参与判定。 */
  'agent.tool_result.read',
  /** 有可等待信号时注册；模型提问依赖它而不是普通工具调用。 */
  'agent.ask_user',
  /** 定义声明 orchestration 时注册，是派发子 run 的唯一入口。 */
  'orchestration.dispatch',
  /** 绑定 Skill 且白名单声明时注册。 */
  SKILL_READ_REFERENCE_TOOL_ID,
  SKILL_READ_INSTRUCTIONS_TOOL_ID
] as const

export type HarnessBuiltinToolId = (typeof HARNESS_BUILTIN_TOOL_IDS)[number]

/** 只随 Skill 绑定注册的工具：声明它们却没有 skills 时，运行时永远补不上。 */
export const SKILL_TOOL_IDS: readonly string[] = [
  SKILL_READ_REFERENCE_TOOL_ID,
  SKILL_READ_INSTRUCTIONS_TOOL_ID
]
