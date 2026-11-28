import { isTerminalRunStatus, type AgentRunStatus } from '@agent2live/contracts'
import { AgentRuntimeError, type PersistedAgentEvent } from '../contracts'
import { toolInternalsOf, type ToolHandle, type ToolSideEffect } from '../tools/definition'

/** 重启后运行的中断分类：可安全继续、等待外部输入或结果不可判定。 */
export type InterruptionDecision = 'resume' | 'unknown_outcome' | 'waiting_user' | 'waiting_child'

export interface ClassifyInterruptionInput {
  status: AgentRunStatus
  events: PersistedAgentEvent[]
  sideEffectOf: (toolId: string) => ToolSideEffect | null
  /**
   * 该 run 的 worker 租约已过期：说明原进程可能在任何位置失联。分类规则仍只看中断点，
   * 该标记由扫描用于决定是否由本进程处理，并进入审计区分“仍被其它 worker 持有”。
   */
  leaseExpired?: boolean
}

function payloadRecord(event: PersistedAgentEvent): Record<string, unknown> | null {
  const payload = event.payload
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null
  return payload as Record<string, unknown>
}

function callIdOf(event: PersistedAgentEvent): string | null {
  const callId = payloadRecord(event)?.callId
  return typeof callId === 'string' ? callId : null
}

/**
 * 未完成的调用只由开始/完成事件按流顺序配对得出：请求过但未开始的调用没有执行副作用；
 * 完成事件只结束此前已开始的同 id 调用，孤立的完成不会掩盖之后才开始的新调用。
 * 缺少 callId 的开始事件无法与完成事件配对，也计入未完成，让分类收敛到不可判定。
 * 返回值是每个未完成调用的工具 id，null 表示身份无法从事件流还原。
 */
function unresolvedToolIds(events: PersistedAgentEvent[]): Array<string | null> {
  const toolIds = new Map<string, string>()
  const active = new Map<string, string | null>()
  for (const event of events) {
    if (event.kind === 'tool.call.requested') {
      const call = payloadRecord(event)?.call
      if (typeof call !== 'object' || call === null || Array.isArray(call)) continue
      const { id, name } = call as Record<string, unknown>
      if (typeof id === 'string' && typeof name === 'string') toolIds.set(id, name)
      continue
    }
    if (event.kind === 'tool.call.started') {
      const callId = callIdOf(event)
      if (callId === null) active.set(`unparsed:${event.seq}`, null)
      else active.set(callId, toolIds.get(callId) ?? null)
      continue
    }
    if (event.kind === 'tool.call.completed') {
      const callId = callIdOf(event)
      if (callId !== null) active.delete(callId)
    }
  }
  return [...active.values()]
}

/** 只读与纯计算调用可以重新执行；提案、写入与外部副作用都可能已经生效。 */
function isResumableSideEffect(sideEffect: ToolSideEffect | null): boolean {
  return sideEffect === 'none' || sideEffect === 'read'
}

/**
 * 按中断位置分类一个非终态运行。等待用户与等待子级是持久状态，重启后保持原样；
 * 审批结果无法从事件流确定，一律视为不可判定。其余状态检查所有已开始但未完成的
 * 工具调用：任一调用有副作用或无法解析工具身份，都按 fail closed 收敛为不可判定。
 * 租约是否过期不改变这张表：过期只说明原持有者失联，中断点仍是唯一可采信的事实。
 */
export function classifyInterruption(input: ClassifyInterruptionInput): InterruptionDecision {
  const { status } = input
  if (isTerminalRunStatus(status)) {
    throw new AgentRuntimeError('AGENT_STATE_TRANSITION_INVALID', {
      reason: 'TERMINAL_STATUS',
      status
    })
  }
  if (status === 'waiting_user') return 'waiting_user'
  if (status === 'waiting_child') return 'waiting_child'
  if (status === 'waiting_approval') return 'unknown_outcome'
  const resumable = unresolvedToolIds(input.events).every(
    (toolId) => toolId !== null && isResumableSideEffect(input.sideEffectOf(toolId))
  )
  return resumable ? 'resume' : 'unknown_outcome'
}

/**
 * 从注册句柄还原每个工具声明的副作用，供重启扫描判定中断的调用能否重放。
 * 未注册的 id 返回 null；调用方必须把它当有副作用处理，不能默认放行。
 */
export function toolSideEffects(handles: readonly ToolHandle[]): (toolId: string) => ToolSideEffect | null {
  const sideEffects = new Map<string, ToolSideEffect>()
  for (const handle of handles) {
    const internals = toolInternalsOf(handle)
    if (internals) sideEffects.set(handle.id, internals.spec.sideEffect)
  }
  return (toolId) => sideEffects.get(toolId) ?? null
}
