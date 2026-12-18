import { billableTokensOf, cachedInputTokensOf, type RolloutBudget } from '../budget/rollout-budget'
import { resolveTokenBudget } from '../budget/resolve'
import type {
  AgentBudgetReason,
  AgentUsage,
  BudgetLedgerSnapshot,
  CheckpointBudget,
  Clock,
  ContextSection,
  NonPipelineAgentDefinition
} from '../contracts'

/** 达到预算上限 80% 时发一次提醒，让模型提前收敛。 */
export const BUDGET_WARNING_RATIO = 0.8

/** 连续自动压缩失败达到上限后停止再次尝试（对齐 Claude MAX_CONSECUTIVE_AUTOCOMPACT_FAILURES）。 */
export const MAX_CONSECUTIVE_COMPACTION_FAILURES = 3

/** 预算判定三档：warning 只提醒，exhausted 在记账边界中止 run。 */
export type BudgetStage = 'ok' | 'warning' | 'exhausted'

export type BudgetScope = 'run' | 'rollout'

interface BudgetStatusFields {
  usage: CheckpointBudget
  /** 距硬墙钟的剩余毫秒数；耗尽时为 0。 */
  remainingWallTimeMs: number
  /** 距 token 预算的剩余量；触发共享账本时取共享额度，未配置时为 null。 */
  remainingTokens: number | null
  /** 当前判定所属维度：本 run 限额或共享账本。 */
  scope: BudgetScope
  /** 与当前判定对应的账本快照。 */
  ledger: BudgetLedgerSnapshot
}

export type BudgetStatus =
  | ({ stage: 'ok'; reason: null } & BudgetStatusFields)
  | ({ stage: 'warning'; reason: AgentBudgetReason } & BudgetStatusFields)
  | ({ stage: 'exhausted'; reason: AgentBudgetReason } & BudgetStatusFields)

/** 预算只读取与记账；exhausted 状态由循环按失败边界收敛。 */
export interface RunBudget {
  advanceStep(): void
  advanceToolCall(): void
  chargeUsage(usage: AgentUsage | null): void
  status(): BudgetStatus
  consecutiveCompactionFailures(): number
  recordCompactionFailure(): number
  resetCompactionFailures(): void
  snapshot(): CheckpointBudget
}

/** 恢复参数：计数从最近检查点继续，墙钟始终从 run 创建时间起算。 */
export interface RunBudgetOptions {
  rolloutBudget?: RolloutBudget
  initial?: CheckpointBudget
  startedAt?: number
}

interface BudgetState {
  steps: number
  toolCalls: number
  inputTokens: number
  outputTokens: number
  cachedInputTokens: number
  consecutiveFailures: number
}

interface BudgetStatusInput {
  limits: NonPipelineAgentDefinition['limits']
  state: BudgetState
  clock: Clock
  startedAt: number
  tokenBudget: number | undefined
  rolloutBudget: RolloutBudget | undefined
}

function usedBillableTokensOf(state: BudgetState): number {
  return billableTokensOf({
    inputTokens: state.inputTokens,
    outputTokens: state.outputTokens,
    cachedInputTokens: state.cachedInputTokens
  })
}

/** 检查点预算快照；零值连续失败计数与缓存命中省略，保持既有事件载荷形状稳定。 */
function snapshotOf(state: BudgetState): CheckpointBudget {
  return {
    steps: state.steps,
    toolCalls: state.toolCalls,
    inputTokens: state.inputTokens,
    outputTokens: state.outputTokens,
    ...(state.cachedInputTokens > 0 ? { cachedInputTokens: state.cachedInputTokens } : {}),
    ...(state.consecutiveFailures > 0 ? { consecutiveCompactionFailures: state.consecutiveFailures } : {})
  }
}

function runLedgerOf(state: BudgetState, tokenBudget: number | undefined): BudgetLedgerSnapshot {
  return { usedTokens: usedBillableTokensOf(state), limitTokens: tokenBudget ?? null }
}

function rolloutLedgerOf(rolloutBudget: RolloutBudget): BudgetLedgerSnapshot {
  return {
    usedTokens: rolloutBudget.snapshot().tokens,
    limitTokens: rolloutBudget.limitTokens() ?? null
  }
}

function remainingTokensOf(input: {
  reason: AgentBudgetReason | null
  tokenBudget: number | undefined
  usedTokens: number
  rolloutBudget: RolloutBudget | undefined
}): number | null {
  const { reason, tokenBudget, usedTokens, rolloutBudget } = input
  if (reason === 'rollout_budget' && rolloutBudget) {
    const limit = rolloutBudget.limitTokens()
    if (limit === undefined) return null
    return Math.max(0, limit - rolloutBudget.snapshot().tokens)
  }
  if (tokenBudget === undefined) return null
  return Math.max(0, tokenBudget - usedTokens)
}

/** 先判定硬上限再判定 warning：exhausted 永远优先，warning 只产生提醒文本。 */
function budgetStatusOf(input: BudgetStatusInput): BudgetStatus {
  const { limits, state, clock, startedAt, tokenBudget, rolloutBudget } = input
  const elapsed = clock.now() - startedAt
  const remainingWallTimeMs = Math.max(0, limits.maxWallTimeMs - elapsed)
  const usage = snapshotOf(state)
  const usedTokens = usedBillableTokensOf(state)
  const make = (
    stage: BudgetStatus['stage'],
    reason: AgentBudgetReason | null,
    wallTimeMs = remainingWallTimeMs
  ): BudgetStatus => {
    const scope: BudgetScope = reason === 'rollout_budget' ? 'rollout' : 'run'
    const rollout = rolloutBudget && scope === 'rollout' ? rolloutLedgerOf(rolloutBudget) : null
    const ledger = rollout ?? runLedgerOf(state, tokenBudget)
    return {
      stage,
      reason,
      usage,
      remainingWallTimeMs: wallTimeMs,
      remainingTokens: remainingTokensOf({ reason, tokenBudget, usedTokens, rolloutBudget }),
      scope,
      ledger
    } as BudgetStatus
  }
  // 硬终止优先级固定为：墙钟 > 共享账本 > token；任意一项到达即停止继续判定。
  if (elapsed > limits.maxWallTimeMs) return make('exhausted', 'wall_time', 0)
  if (rolloutBudget?.exhausted()) return make('exhausted', 'rollout_budget')
  if (tokenBudget !== undefined && usedTokens >= tokenBudget) return make('exhausted', 'tokens')
  if (rolloutBudget?.reminderDue(BUDGET_WARNING_RATIO)) return make('warning', 'rollout_budget')
  if (elapsed >= limits.maxWallTimeMs * BUDGET_WARNING_RATIO) return make('warning', 'wall_time')
  if (tokenBudget !== undefined && usedTokens >= tokenBudget * BUDGET_WARNING_RATIO) {
    return make('warning', 'tokens')
  }
  return make('ok', null)
}

/**
 * 预算以累计用量为边界：token 预算与共享 rollout 预算到达上限时标记 exhausted；
 * 墙钟越过 maxWallTimeMs 同样 exhausted；步数与工具调用只记账供审计展示。
 */
export function createRunBudget(
  limits: NonPipelineAgentDefinition['limits'],
  clock: Clock,
  options: RunBudgetOptions = {}
): RunBudget {
  const state: BudgetState = {
    steps: options.initial?.steps ?? 0,
    toolCalls: options.initial?.toolCalls ?? 0,
    inputTokens: options.initial?.inputTokens ?? 0,
    outputTokens: options.initial?.outputTokens ?? 0,
    cachedInputTokens: options.initial?.cachedInputTokens ?? 0,
    consecutiveFailures: options.initial?.consecutiveCompactionFailures ?? 0
  }
  const startedAt = options.startedAt ?? clock.now()
  const tokenBudget = resolveTokenBudget({
    tokenBudget: limits.tokenBudget,
    rolloutTokenLimit: options.rolloutBudget?.limitTokens()
  }).tokenBudget
  return {
    advanceStep() {
      state.steps += 1
    },
    advanceToolCall() {
      state.toolCalls += 1
    },
    chargeUsage(usage) {
      if (!usage) return
      state.inputTokens += Math.max(0, usage.inputTokens ?? 0)
      state.outputTokens += Math.max(0, usage.outputTokens ?? 0)
      state.cachedInputTokens += cachedInputTokensOf(usage)
      options.rolloutBudget?.charge(usage)
    },
    status() {
      return budgetStatusOf({
        limits,
        state,
        clock,
        startedAt,
        tokenBudget,
        rolloutBudget: options.rolloutBudget
      })
    },
    consecutiveCompactionFailures() {
      return state.consecutiveFailures
    },
    recordCompactionFailure() {
      state.consecutiveFailures += 1
      return state.consecutiveFailures
    },
    resetCompactionFailures() {
      state.consecutiveFailures = 0
    },
    snapshot() {
      return snapshotOf(state)
    }
  }
}

function budgetLabel(reason: AgentBudgetReason): string {
  if (reason === 'wall_time') return '运行时间'
  if (reason === 'rollout_budget') return '共享预算'
  return '单 run token 预算'
}

/** 预算提醒节：只做 warning 提示，不限制工具也不要求收尾。 */
export function budgetReminderSection(input: { status: BudgetStatus }): ContextSection | null {
  if (input.status.stage !== 'warning') return null
  const tokenPart =
    input.status.remainingTokens === null
      ? ''
      : `，${input.status.scope === 'rollout' ? '共享账本' : '单 run'}剩余 token 约 ${input.status.remainingTokens}`
  return {
    id: 'budget',
    kind: 'summary',
    text: `预算接近上限（${budgetLabel(input.status.reason)}）：剩余墙钟约 ${Math.ceil(input.status.remainingWallTimeMs / 1000)} 秒${tokenPart}。请收敛验证并尽快给出最终结果。`
  }
}

/** 预算原因到稳定错误码：预算耗尽或墙钟越过上限时使用。 */
export function budgetErrorCode(reason: AgentBudgetReason | null): string {
  if (reason === 'wall_time') return 'AGENT_BUDGET_WALLTIME'
  if (reason === 'rollout_budget') return 'AGENT_BUDGET_ROLLOUT_BUDGET'
  if (reason === 'tokens') return 'AGENT_BUDGET_TOKENS'
  return 'AGENT_BUDGET_EXHAUSTED'
}
