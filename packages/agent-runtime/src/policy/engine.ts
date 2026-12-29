import type { PolicyContext, PolicyEngine } from './types'

/** 定义级审批覆盖优先于工具自身声明；未列出的工具沿用工具声明。 */
function approvalOf(input: PolicyContext): PolicyContext['tool']['approval'] {
  if (input.tool.requiresApproval) return 'always'
  const overrides =
    'toolApprovalOverrides' in input.definition ? input.definition.toolApprovalOverrides : undefined
  return overrides?.[input.tool.id] ?? input.tool.approval
}

/**
 * 固定规则顺序：作用域与基底先于审批，越权调用不会进入审批挂起；
 * 白名单由 registry 在执行前挡住，策略层不再重复判定。
 */
export function createDefaultPolicyEngine(): PolicyEngine {
  return {
    decide(input) {
      const tool = input.tool
      const approval = approvalOf(input)
      if (tool.scope) {
        if (input.binding === null) {
          return { outcome: 'deny', rule: 'SCOPE_KIND', code: 'TOOL_SCOPE_DENIED' }
        }
        if (
          input.binding.rootScope.kind !== input.run.scope.kind ||
          input.binding.rootScope.id !== input.run.scope.id
        ) {
          return { outcome: 'deny', rule: 'SCOPE_KIND', code: 'TOOL_SCOPE_DENIED' }
        }
        if (tool.scope.requiresBase) {
          const expected = input.run.baseHashes[input.binding.rootScope.kind]
          if (expected === undefined) {
            return { outcome: 'deny', rule: 'SCOPE_BASE_REQUIRED', code: 'TOOL_BASE_REQUIRED' }
          }
          if (input.binding.resource.baseHash !== expected) {
            return { outcome: 'deny', rule: 'SCOPE_BASE_MISMATCH', code: 'TOOL_BASE_MISMATCH' }
          }
        }
      }
      if (input.permission?.decision === 'deny') {
        return { outcome: 'deny', rule: 'PERMISSION_DENIED', code: 'PERMISSION_DENIED' }
      }
      if (approval === 'always') {
        return { outcome: 'require_approval', rule: 'APPROVAL_ALWAYS' }
      }
      if (input.permission?.decision === 'ask') {
        return { outcome: 'require_approval', rule: 'PERMISSION_ASK' }
      }
      if (
        approval === 'policy' &&
        (tool.sideEffect === 'workspace-write' || tool.sideEffect === 'external')
      ) {
        return { outcome: 'require_approval', rule: 'APPROVAL_POLICY_WRITE' }
      }
      return { outcome: 'allow', rule: 'DEFAULT_ALLOW' }
    }
  }
}
