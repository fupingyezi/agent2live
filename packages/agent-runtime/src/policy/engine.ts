import type { PolicyDecision, PolicyEngine } from '../contracts'

/**
 * 默认策略只解释工具的 approval 声明：显式 always 一律挂起；
 * policy 声明下仅写入与外部副作用需要人工确认，读取、纯计算与提案直接放行。
 * 白名单由 registry 在执行前挡住，策略层不再重复判定。
 */
export function createDefaultPolicyEngine(): PolicyEngine {
  return {
    decide(input) {
      if (input.approval === 'always') return { outcome: 'require_approval' }
      const risky = input.sideEffect === 'workspace-write' || input.sideEffect === 'external'
      if (input.approval === 'policy' && risky) return { outcome: 'require_approval' }
      return { outcome: 'allow' }
    }
  }
}

/** 审计用的稳定决策标签；规则库细化后由策略引擎直接给出规则标识。 */
export function policyRuleOf(decision: PolicyDecision): string {
  if (decision.outcome === 'deny') return 'policy.deny'
  if (decision.outcome === 'require_approval') return 'policy.require_approval'
  return 'policy.allow'
}
