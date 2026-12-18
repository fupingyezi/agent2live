import type { AgentDefinition, ToolHandle } from '@agent2live/agent-runtime'

/** 宿主按 scope 种类注册的扩展单元：定义、工具、快照与基底验证同属一个领域。 */
export interface AgentDomainRegistration {
  scopeKind: string
  definitions: readonly AgentDefinition[]
  tools: readonly ToolHandle[]
  resolveSnapshot(
    scopeId: string,
    context: Record<string, unknown>
  ): Promise<{ snapshot: unknown; baseHashes: Record<string, string> }>
  verifyBase(scopeId: string, recorded: Record<string, string>): Promise<string[]>
  /** 冻结并校验子 run 必须继承的父任务键；返回最终子上下文。 */
  freezeChildContext?(
    parentContext: Record<string, unknown>,
    childContext: Record<string, unknown>
  ): Record<string, unknown>
  /** 为 pipeline 注入本领域的确定性能力；快照是本次 run 冻结的上下文。 */
  pipelineHost?(input: {
    runId: string
    snapshot: unknown
  }): Promise<Readonly<Record<string, unknown>>> | Readonly<Record<string, unknown>>
  /** 从 run 的冻结上下文读取用户可见输入正文；没有用户输入的运行返回 null。 */
  extractUserMessage?(context: Record<string, unknown>): string | null
}

/** 业务结果表需要单列引用产生它的 Provider 调用；读取即消费，避免失败运行长期占位。 */
export interface AgentInvocationTracker {
  lastFor(runId: string): string | null
}
