/** 循环模块的兼容门面：调用方从 engine 导入，真实实现按职责分布在同目录独立模块。 */
export { DEFAULT_MODEL_MAX_OUTPUT_TOKENS, FALLBACK_MAX_OUTPUT_TOKENS } from '../budget/resolve'
export {
  BUDGET_WARNING_RATIO,
  MAX_CONSECUTIVE_COMPACTION_FAILURES,
  budgetErrorCode,
  budgetReminderSection,
  createRunBudget
} from './step-budget'
export type { BudgetStage, BudgetStatus, RunBudget, RunBudgetOptions } from './step-budget'
export type { CompletionGuardResult, AgentState, LoopOutcome, StepInbox } from './types'
export { runLoop } from './runner'
export {
  MAX_PARALLEL_SAFE_TOOLS,
  RUNTIME_MEDIA_MAX_PER_STEP,
  RUNTIME_MEDIA_MAX_STEPS,
  createRuntimeMediaTracker
} from './tool-batch'
export type { RuntimeMediaTracker } from './tool-batch'
export { AGENT_TOOL_RESULT_MESSAGE_LIMIT } from '../tools/definition'
