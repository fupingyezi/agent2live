import type { AgentDefinition } from '../agent/definitions'
import type { AgentRunRecord } from '../ports/store'

/**
 * 会话前缀的成员资格只由固定事实决定：根 run、已完成、完成时间不晚于当前 run 的创建时间。
 * 当前 run 创建之后才完成的运行永远不进入前缀，恢复时前缀因此不会因并发完成而改变。
 */
export function isSessionPrefixRun(candidate: AgentRunRecord, current: AgentRunRecord): boolean {
  if (candidate.id === current.id) return false
  if (candidate.depth !== 0) return false
  if (candidate.status !== 'completed') return false
  if (candidate.finishedAt === null) return false
  return candidate.finishedAt <= current.createdAt
}

/**
 * 只有模型执行的完成 run 能重建成对话消息：工具工作流的事件没有 assistant 轮次，
 * 严格重建会把它的工具结果当成无主调用。
 *
 * 成员资格依赖当前活跃的定义注册表，并按失败关闭处理：定义已不可解析的前缀不进入历史，
 * 恢复不能凭事件内容猜测它原本的执行模式。
 */
export function isReplayableModelRun(
  candidate: AgentRunRecord,
  definitionOf: (definitionId: string, definitionVersion: string) => AgentDefinition | null
): boolean {
  const definition = definitionOf(candidate.definitionId, candidate.definitionVersion)
  return definition !== null && (definition.kind === 'single' || definition.kind === 'child')
}
