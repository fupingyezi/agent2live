import { hashCanonical } from '@agent2live/contracts'

/** 只有这些状态的运行会在下次启动时恢复；存在它们时先不转换关联文档。 */
export const PENDING_RUN_STATUSES = [
  'queued',
  'running',
  'waiting_approval',
  'waiting_user',
  'waiting_child'
] as const

export interface RunHashIdentity {
  definitionId: string
  definitionVersion: string
  scopeKind: string
  scopeId: string
}

/** 运行上下文哈希覆盖冻结的定义、作用域与输入；一次性转换改写输入后按同一公式重算。 */
export function runContextHash(identity: RunHashIdentity, context: unknown): string {
  return hashCanonical({
    definitionId: identity.definitionId,
    definitionVersion: identity.definitionVersion,
    scope: { kind: identity.scopeKind, id: identity.scopeId },
    context
  })
}
