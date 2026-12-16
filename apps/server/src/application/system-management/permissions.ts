import type Database from 'better-sqlite3'
import {
  updatePermissionPolicyInputSchema,
  type PermissionCapability,
  type PermissionDecision,
  type PermissionPolicyDto,
  type UpdatePermissionPolicyInput
} from '@agent2live/contracts'
import { AppError } from '../../platform/errors'
import type { Clock } from '../../platform/services/clock'

interface PolicyRow {
  capability: PermissionPolicyDto['capability']
  decision: PermissionDecision
  options_json: string
  row_version: number
  updated_at: number
}

function toDto(row: PolicyRow): PermissionPolicyDto {
  return {
    capability: row.capability,
    decision: row.decision,
    options: JSON.parse(row.options_json) as Record<string, unknown>,
    rowVersion: row.row_version,
    updatedAt: row.updated_at
  }
}

export function mergePermissionDecisions(
  global: PermissionDecision,
  override?: PermissionDecision
): PermissionDecision {
  if (override === undefined) return global
  const rank: Record<PermissionDecision, number> = { allow: 1, ask: 2, deny: 3 }
  return rank[override] > rank[global] ? override : global
}

export interface PermissionPolicyService {
  list(): Promise<PermissionPolicyDto[]>
  update(input: UpdatePermissionPolicyInput, expectedRowVersion: number): Promise<PermissionPolicyDto>
  /** 运行时同步读取：未配置的能力按 deny 收口。 */
  decisionOf(capability: PermissionCapability): PermissionDecision
}

export function createPermissionPolicyService(input: {
  db: Database.Database
  clock: Clock
}): PermissionPolicyService {
  async function list(): Promise<PermissionPolicyDto[]> {
    return (
      input.db.prepare('select * from permission_policies order by capability asc').all() as PolicyRow[]
    ).map(toDto)
  }

  return {
    list,
    decisionOf(capability) {
      const row = input.db
        .prepare('select decision from permission_policies where capability = ?')
        .get(capability) as { decision?: unknown } | undefined
      const decision = row?.decision
      return decision === 'allow' || decision === 'ask' || decision === 'deny' ? decision : 'deny'
    },
    async update(rawInput, expectedRowVersion) {
      const parsed = updatePermissionPolicyInputSchema.safeParse(rawInput)
      if (!parsed.success) {
        throw new AppError('REQUEST_INVALID', { reason: 'invalid_permission_policy' })
      }
      const current = input.db
        .prepare('select * from permission_policies where capability = ?')
        .get(parsed.data.capability) as PolicyRow | undefined
      if (!current) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'permission-policy' })
      if (current.row_version !== expectedRowVersion) {
        throw new AppError('RESOURCE_STALE', {
          expected: String(expectedRowVersion),
          actual: String(current.row_version)
        })
      }
      input.db
        .prepare(
          `update permission_policies
         set decision = ?, options_json = ?, row_version = row_version + 1, updated_at = ?
         where capability = ? and row_version = ?`
        )
        .run(
          parsed.data.decision,
          JSON.stringify(parsed.data.options ?? JSON.parse(current.options_json)),
          input.clock.now(),
          parsed.data.capability,
          expectedRowVersion
        )
      const row = input.db
        .prepare('select * from permission_policies where capability = ?')
        .get(parsed.data.capability) as PolicyRow
      return toDto(row)
    }
  }
}
