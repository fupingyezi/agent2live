import type { PermissionCapability, PermissionDecision } from '@agent2live/contracts'
import type { ToolApproval, ToolSideEffect } from '../tools/definition'
import type { AgentDefinition } from './definitions'

/** 宿主解析出的资源绑定：资源自身与它所属的根 scope，baseHash 是宿主读取的当前状态。 */
export interface ScopeBinding {
  rootScope: { kind: string; id: string }
  resource: { kind: string; id: string; baseHash: string | null }
}

/**
 * 工具的资源作用域声明。绑定只能由宿主从输入中的资源引用出发权威解析，
 * 工具实现的口头声明不参与判定；resolveBinding 抛错即视为越权。
 */
export interface ToolScope {
  kinds: readonly string[]
  requiresBase: boolean
  resolveBinding(
    input: unknown,
    context: { run: { id: string; scope: { kind: string; id: string } } }
  ): Promise<ScopeBinding>
}

/** 策略规则的稳定标识；每个决策携带规则，审计按规则归因而非按结果猜原因。 */
export type PolicyRuleId =
  | 'SCOPE_KIND'
  | 'SCOPE_BASE_REQUIRED'
  | 'SCOPE_BASE_MISMATCH'
  | 'PERMISSION_DENIED'
  | 'PERMISSION_ASK'
  | 'APPROVAL_ALWAYS'
  | 'APPROVAL_POLICY_WRITE'
  | 'PROOF_REQUIRED'
  | 'BUDGET_FROZEN'
  | 'DEFAULT_ALLOW'

/** 三态决策：拒绝携带可回给模型的结构化错误码，审批声明是否需要一次性 proof。 */
export type PolicyDecision =
  | { outcome: 'allow'; rule: PolicyRuleId }
  | { outcome: 'deny'; rule: PolicyRuleId; code: string }
  | { outcome: 'require_approval'; rule: PolicyRuleId; requiresProof: boolean }

/** 判定输入：run 的固定 scope 与基底、工具声明、宿主解析出的绑定与定义一并交给策略。 */
export interface PolicyContext {
  run: { id: string; scope: { kind: string; id: string }; baseHashes: Record<string, string> }
  tool: {
    id: string
    sideEffect: ToolSideEffect
    approval: ToolApproval
    proof: 'none' | 'required'
    scope?: ToolScope
  }
  /** 调用方先执行 tool.scope.resolveBinding；解析抛错时传 null。 */
  binding: ScopeBinding | null
  /** 宿主按工具声明的能力解析出的最严格权限决定；缺省表示未声明能力。 */
  permission?: {
    capabilities: readonly PermissionCapability[]
    decision: PermissionDecision
  }
  definition: AgentDefinition
}

export interface PolicyEngine {
  decide(input: PolicyContext): PolicyDecision
}
