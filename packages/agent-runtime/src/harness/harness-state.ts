import type { AgentSessionMemory } from '@agent2live/contracts'
import type { AgentRunRecord } from '../ports/store'
import type { RolloutBudget } from '../budget/rollout-budget'
import type { ChunkEmitter } from '../events/emitter'
import type { AskUserInput, UserAnswers } from '../interaction/ask-user'
import type { RunInbox } from '../interaction/inbox'
import type { SkillRuntime } from '../skills/runtime'

/** 重新装填的等待点：invocationId 是原调用审计行的定位，deadline 是本次等待的绝对截止时间。 */
export interface PendingAsk {
  callId: string
  input: AskUserInput
  invocationId: string | null
  deadline: number
  timer: ReturnType<typeof setTimeout> | null
  settled: boolean
}

/** 内存等待点同时保存问题原文：回答必须按同一组问题校验，resolve 返回是否真正接收了答案。 */
export interface UserWaiter {
  input: AskUserInput
  resolve(answers: UserAnswers): boolean
}

/** Harness 的跨闭包可变状态：集中声明，避免二十余个变量散落在同一函数作用域。 */
export interface HarnessState {
  controllers: Map<string, AbortController>
  emitters: Map<string, ChunkEmitter>
  pendingEmitters: Map<string, Promise<ChunkEmitter>>
  inboxes: Map<string, RunInbox>
  loopTasks: Set<Promise<void>>
  // 循环任务按 run 登记：关闭时只等待真正停止的循环，等待用户回答的循环保留等待点。
  loopTaskByRun: Map<string, Promise<void>>
  // 每轮循环的安静停止句柄：关闭挂起中的循环只停心跳，不中止等待本身。
  loopShutdowns: Map<string, () => void>
  // 关闭后不再产生新写入：保留的等待点在超时或心跳路径上都必须短路。
  closing: boolean
  // 已保留等待点的 run：重复关闭或 run 被别的实例推进后，本实例仍不能等待这些循环收敛。
  suspendedLoops: Set<string>
  resumeTasks: Map<string, Promise<AgentRunRecord>>
  terminalWaiters: Map<string, Set<(run: AgentRunRecord) => void>>
  userWaiters: Map<string, UserWaiter>
  // 关闭时保留等待点的清理句柄：真正摘除返回 true，已经结算的等待点不能算作保留。
  userSuspensions: Map<string, () => boolean>
  // 进行中的回答与超时提交：关闭先等它们落定，避免关闭期间再出现新的推进。
  askTasks: Set<Promise<void>>
  // 重启后重新装填的提问不绑定循环：回答或超时先补齐 durable 结果，再调度下一段循环。
  pendingAsks: Map<string, PendingAsk>
  // 活跃子 run 按父 run 分组：集合清空即父 run 不再等待子级；级联中断与迟到创建都以它为准。
  activeChildren: Map<string, Set<string>>
  // 父 run 的等待态只由活跃子集合派生；注册与子级收敛共享同一条串行链。
  parentStatusLocks: Map<string, Promise<void>>
  cancelledParents: Set<string>
  // 编排工作流共享的预算账本，键是 Coordinator run；子 run 沿 parentRunId 链继承同一实例。
  rolloutBudgets: Map<string, RolloutBudget>
  // 本实例持有的租约及代次：只有当代次仍匹配时释放才生效，迟到的旧循环不能清掉新循环的租约。
  leasedRuns: Map<string, number>
  leaseSequence: number
  // 已判定丢失租约的 run：循环的兜底异常与结果路径都不再写事件或状态。
  lostLeases: Set<string>
  skillRuntimeInstance: SkillRuntime | null
  // 同一会话同一来源 hash 的压缩请求共享一次 provider 调用；提交仍由 sourceHash CAS 兜底。
  sessionCompactTasks: Map<string, Promise<AgentSessionMemory | null>>
}

/** 每个 harness 实例持有独立状态；工厂外置让组装函数只保留编排职责。 */
export function createHarnessState(): HarnessState {
  return {
    controllers: new Map<string, AbortController>(),
    emitters: new Map<string, ChunkEmitter>(),
    pendingEmitters: new Map<string, Promise<ChunkEmitter>>(),
    inboxes: new Map<string, RunInbox>(),
    loopTasks: new Set<Promise<void>>(),
    loopTaskByRun: new Map<string, Promise<void>>(),
    loopShutdowns: new Map<string, () => void>(),
    closing: false,
    suspendedLoops: new Set<string>(),
    resumeTasks: new Map<string, Promise<AgentRunRecord>>(),
    terminalWaiters: new Map<string, Set<(run: AgentRunRecord) => void>>(),
    userWaiters: new Map<string, UserWaiter>(),
    userSuspensions: new Map<string, () => boolean>(),
    askTasks: new Set<Promise<void>>(),
    pendingAsks: new Map<string, PendingAsk>(),
    activeChildren: new Map<string, Set<string>>(),
    parentStatusLocks: new Map<string, Promise<void>>(),
    cancelledParents: new Set<string>(),
    rolloutBudgets: new Map<string, RolloutBudget>(),
    leasedRuns: new Map<string, number>(),
    leaseSequence: 0,
    lostLeases: new Set<string>(),
    skillRuntimeInstance: null,
    sessionCompactTasks: new Map()
  }
}
