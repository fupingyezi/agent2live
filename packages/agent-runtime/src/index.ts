/** Agent Harness 公共类型与运行时错误。 */
export * from './events/chunks'
export * from './context/types'
export * from './agent/definition-validation'
export * from './agent/definitions'
export * from './agent/errors'
export * from './events/types'
export * from './loop/messages'
export * from './output/types'
export * from './policy/types'
export * from './ports/provider'
export * from './ports/runtime'
export * from './agent/status'
export * from './ports/store'
export type {
  AgentSessionImage,
  AgentSessionMemory,
  PermissionCapability,
  PermissionDecision
} from '@agent2live/contracts'
export { resolveMcpToolIds } from './harness/tool-exposure'

/** 运行操作模型、稳定身份、内容块与工具展示语义。 */
export * from './operations/model'
export * from './operations/presentation'

/** 领域投影到模型上下文的装配与预算截断。 */
export * from './context/assembler'

/** 模型结构化输出契约：由定义 schema 生成稳定的 JSON Schema 文本与 hash。 */
export * from './output/contract'

/** 面向用户结论字段的共享写作规范。 */
export { USER_FACING_CONCLUSION_GUIDELINES } from './output/conclusion-guidelines'

/** 结构化事件发射：durable 持久化并链式校验，ephemeral 仅实时推送。 */
export * from './events/emitter'

/** 工具规格、注册句柄与宿主 hook 契约；registry 仅供 Harness 内部使用。 */
export {
  AGENT_TOOL_CONTRACT_OUTPUT_LIMIT,
  AGENT_TOOL_OUTPUT_LIMIT,
  AGENT_TOOL_RESULT_MESSAGE_LIMIT,
  defineTool,
  toolParametersJson,
  toolSpecOf,
  toolSpecOfHandle
} from './tools/definition'
export type {
  AgentToolGateway,
  Tool,
  ToolApproval,
  ToolContext,
  ToolExecute,
  ToolGuard,
  ToolHandle,
  ToolHook,
  ToolHookCall,
  ToolHookOutcome,
  ToolHookResult,
  ToolMediaOutput,
  ToolResultKind,
  ToolSideEffect,
  ToolSpecification
} from './tools/definition'
export type { PreparedToolCall } from './tools/registry'
export {
  staticToolUI,
  type ToolUI,
  type ToolProgress,
  type OperationPresentation
} from './operations/presentation'
export { normalizeToolError, summarizeToolFailure } from './tools/errors'
export type { ToolErrorNormalizer } from './tools/errors'

/** 运行时按条件注册的内置工具 id；定义白名单与注册期校验共用这一份清单。 */
export {
  HARNESS_BUILTIN_TOOL_IDS,
  SKILL_READ_INSTRUCTIONS_TOOL_ID,
  SKILL_READ_REFERENCE_TOOL_ID,
  SKILL_TOOL_IDS
} from './tools/builtin'
export type { HarnessBuiltinToolId } from './tools/builtin'

/** 按 artifactId 读取文本产物的只读内置工具；是否可见仍由定义白名单决定。 */
export { createArtifactReadTool } from './tools/artifact'

/** 按 callId 读取本 Run 原始工具结果；用于压缩后的按需恢复。 */
export { createToolResultReadTool } from './tools/tool-result'
export type { ToolResultReader } from './tools/tool-result'

/** 单 Agent 循环与执行预算。 */
export * from './loop/engine'

/** 父子共享的 RolloutBudget。 */
export * from './budget/rollout-budget'

/** 上下文与 token 预算解析：模型窗口与定义/账本上限收敛为单一结果。 */
export * from './budget/resolve'

/** 持久消息事件到模型历史的还原与 Provider 请求 hash 校验。 */
export * from './replay/rebuild'

/** 重启后的中断运行分类与工具副作用解析。 */
export * from './recovery/classify'

/** 工具执行权限判定：默认三态策略与审计规则标签。 */
export * from './policy/engine'

/** 确定性 pipeline 执行器：阶段边界、子 run 幂等与最终 proposal 收敛。 */
export { runPipeline } from './pipeline/runner'
export type { PipelineChildRuntime, PipelineRunInput, PipelineRunResult } from './pipeline/types'

/** 外部 Agent 运行器适配与注册表；摘要结构沿用契约中的外部运行摘要。 */
export * from './external/adapter'

/** 运行中交互：转向、补充上下文、提问与审批挂起。 */
export * from './interaction/inbox'
export * from './interaction/ask-user'
export * from './interaction/approval'

/** 审批服务：落库挂起、超时收敛与用户决定。 */
export * from './approvals/service'

/** 唯一运行时门面：创建、恢复、中断、交互与事件订阅；租约 TTL 与心跳间隔同时供测试使用。 */
export { LEASE_HEARTBEAT_MS, LEASE_TTL_MS, createAgentHarness } from './harness/harness'
export type { AgentHarness, HarnessDeps, HarnessTimers } from './harness/harness'

/** 动态脚本沙箱契约与执行工具。 */
export * from './sandbox/backend'
export * from './sandbox/tool'

/** Skill 清单、文件与加载结果类型。 */
export * from './skills/types'

/** 版本化 Skill 的加载校验、参考读取与工具白名单约束。 */
export * from './skills/runtime'

/** Skill 参考文件的按需读取工具：按剩余上下文预算截断并标记。 */
export * from './skills/tool'

/** 运行观测：持久事件到动作日志、回放时间线、审计报告与监控快照的只读投影。 */
export * from './observability'

export { createBashTool, BASH_TOOL_ID, type ShellExecutor } from './tools/bash/tool'
