/** 能产生工具结果的 run 都可取回被压缩的原文；纯提示词 run 不暴露该工具。 */
export const TOOL_RESULT_READ_TOOL_ID = 'agent.tool_result.read'

/**
 * 能产生工具结果的 run 始终可以取回被折叠的原文；纯提示词定义不暴露该工具。
 * 该工具由 Harness 注入，定义白名单只负责业务工具授权。
 */
export function withToolResultRead(allowedTools: readonly string[]): string[] {
  const tools = [...allowedTools]
  // 没有业务工具的定义不会产生可折叠结果，不需要注入取回工具。
  if (tools.length === 0 || tools.includes(TOOL_RESULT_READ_TOOL_ID)) return tools
  tools.push(TOOL_RESULT_READ_TOOL_ID)
  return tools
}
