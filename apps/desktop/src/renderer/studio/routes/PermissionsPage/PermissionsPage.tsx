import React from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { PageHeader, type EmptyProps } from '@agent2live/ui-kit'
import type { PermissionCapability, PermissionDecision } from '@agent2live/contracts'
import { StudioError, StudioLoading } from '@studio/components'
import { listPermissionPolicies, updatePermissionPolicy } from '@studio/agent-management'
import styles from './PermissionsPage.module.scss'

const CAPABILITY_LABELS: Record<PermissionCapability, string> = {
  files: '文件访问',
  commands: '命令执行',
  network: '网络访问',
  external_apps: '外部服务',
  pet: '桌宠能力',
  diagnostics: '数据与诊断'
}

export const PermissionsPage: React.FC<EmptyProps> = () => {
  const queryClient = useQueryClient()
  const query = useQuery({
    queryKey: ['system', 'permission-policies'],
    queryFn: ({ signal }) => listPermissionPolicies(signal)
  })

  const change = async (
    capability: PermissionCapability,
    decision: PermissionDecision,
    rowVersion: number
  ): Promise<void> => {
    await updatePermissionPolicy({ capability, decision }, rowVersion)
    await queryClient.invalidateQueries({ queryKey: ['system', 'permission-policies'] })
  }

  return (
    <div className={`studio-page ${styles.page!}`}>
      <PageHeader
        eyebrow="设置"
        title="权限管理"
        description="这些设置只作用于当前本机的应用和桌宠，不是账号角色。"
      />
      {query.isPending ? <StudioLoading label="正在读取权限策略…" /> : null}
      {query.isError ? (
        <StudioError error={query.error} onRetry={() => void query.refetch()} />
      ) : null}
      <div className={styles.list!}>
        {query.data?.map((policy) => (
          <div key={policy.capability} className={styles.row!}>
            <label htmlFor={`permission-${policy.capability}`}>
              {CAPABILITY_LABELS[policy.capability]}
            </label>
            <select
              id={`permission-${policy.capability}`}
              value={policy.decision}
              onChange={(event) => {
                void change(
                  policy.capability,
                  event.target.value as PermissionDecision,
                  policy.rowVersion
                )
              }}
            >
              <option value="allow">允许</option>
              <option value="ask">每次确认</option>
              <option value="deny">拒绝</option>
            </select>
          </div>
        ))}
      </div>
    </div>
  )
}
