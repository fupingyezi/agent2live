import React from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Button, ConfirmModal, Switch, type EmptyProps } from '@agent2live/ui-kit'
import { Cable, Database, File, Globe, Rabbit, Terminal } from 'lucide-react'
import type { PermissionCapability, PermissionDecision, PermissionPolicyDto } from '@agent2live/contracts'
import {
  ManagementPage,
  ResourceCard,
  listPermissionPolicies,
  updatePermissionPolicy
} from '@studio/agent-management'
import { StudioError, StudioLoading } from '@studio/components'
import styles from './PermissionsPage.module.scss'

interface CapabilityGroup {
  capability: PermissionCapability
  icon: React.ReactNode
  label: string
  description: string
  permission: string
  highRisk: boolean
  riskChip: boolean
}

const GROUPS: CapabilityGroup[] = [
  {
    capability: 'files',
    icon: <File size={15} strokeWidth={1.25} aria-hidden="true" />,
    label: '文件',
    description: '关闭后外部 Agent 与技能目录无法读取工作区文件',
    permission: '读取工作区',
    highRisk: true,
    riskChip: false
  },
  {
    capability: 'commands',
    icon: <Terminal size={15} strokeWidth={1.25} aria-hidden="true" />,
    label: '命令',
    description: '关闭后无法启动 stdio MCP、探测外部 CLI 或执行非沙箱命令',
    permission: '执行本机命令',
    highRisk: true,
    riskChip: true
  },
  {
    capability: 'network',
    icon: <Globe size={15} strokeWidth={1.25} aria-hidden="true" />,
    label: '网络',
    description: '关闭后无法调用外部模型、图像生成、远程分解与远程 MCP',
    permission: '访问外部接口',
    highRisk: true,
    riskChip: false
  },
  {
    capability: 'external_apps',
    icon: <Cable size={15} strokeWidth={1.25} aria-hidden="true" />,
    label: '外部服务',
    description: '关闭后无法连接外部 Agent 应用',
    permission: '连接外部应用',
    highRisk: true,
    riskChip: false
  },
  {
    capability: 'pet',
    icon: <Rabbit size={15} strokeWidth={1.25} aria-hidden="true" />,
    label: '桌宠',
    description: '关闭后桌宠不调用任何已授权资源',
    permission: '桌宠调用资源',
    highRisk: false,
    riskChip: false
  },
  {
    capability: 'diagnostics',
    icon: <Database size={15} strokeWidth={1.25} aria-hidden="true" />,
    label: '数据与诊断',
    description: '关闭后不能导出诊断包',
    permission: '导出诊断',
    highRisk: false,
    riskChip: false
  }
]

/** 开关是两态控件：非 deny 一律呈现为开启，deny 呈现为关闭。 */
const isChecked = (decision: PermissionDecision): boolean => decision !== 'deny'

/** 与权限种子迁移一致的默认决策，供重置默认恢复。 */
const DEFAULT_DECISIONS: Record<PermissionCapability, PermissionDecision> = {
  files: 'ask',
  commands: 'ask',
  network: 'deny',
  external_apps: 'deny',
  pet: 'allow',
  diagnostics: 'ask'
}

interface PendingAllowState {
  capability: PermissionCapability
  rowVersion: number
}

/** 权限管理页：单张能力权限卡，每组一行开关；高风险能力开启前需确认。 */
export const PermissionsPage: React.FC<EmptyProps> = () => {
  const queryClient = useQueryClient()
  const [pendingAllow, setPendingAllow] = React.useState<PendingAllowState | null>(null)
  const [resetting, setResetting] = React.useState(false)
  const query = useQuery({
    queryKey: ['system', 'permission-policies'],
    queryFn: ({ signal }) => listPermissionPolicies(signal)
  })

  const policies = React.useMemo(() => {
    const map = new Map<PermissionCapability, PermissionPolicyDto>()
    for (const policy of query.data ?? []) map.set(policy.capability, policy)
    return map
  }, [query.data])

  const refresh = async (): Promise<void> => {
    await queryClient.invalidateQueries({ queryKey: ['system', 'permission-policies'] })
  }

  const change = async (
    capability: PermissionCapability,
    decision: PermissionDecision,
    rowVersion: number
  ): Promise<void> => {
    try {
      await updatePermissionPolicy({ capability, decision }, rowVersion)
    } finally {
      await refresh()
    }
  }

  const requestToggle = (group: CapabilityGroup, policy: PermissionPolicyDto, next: boolean): void => {
    const decision: PermissionDecision = next ? 'allow' : 'deny'
    if (next && group.highRisk) {
      setPendingAllow({ capability: group.capability, rowVersion: policy.rowVersion })
      return
    }
    void change(group.capability, decision, policy.rowVersion)
  }

  const resetDefaults = async (): Promise<void> => {
    if (query.data === undefined) return
    setResetting(true)
    try {
      for (const policy of query.data) {
        const decision = DEFAULT_DECISIONS[policy.capability]
        if (policy.decision === decision) continue
        await updatePermissionPolicy({ capability: policy.capability, decision }, policy.rowVersion)
      }
    } finally {
      setResetting(false)
      await refresh()
    }
  }

  const renderGroup = (group: CapabilityGroup): React.ReactNode => {
    const policy = policies.get(group.capability)
    return (
      <div key={group.capability} className={styles.group!} data-capability={group.capability}>
        <div className={styles.groupHead!}>
          <span className={styles.groupIcon!}>{group.icon}</span>
          <span className={styles.groupName!}>{group.label}</span>
          {group.riskChip ? <span className={styles.riskChip!}>高风险</span> : null}
          <span className={styles.groupNote!}>{group.description}</span>
        </div>
        <div className={styles.permRow!}>
          <span className={styles.permName!}>{group.permission}</span>
          {policy === undefined ? null : (
            <Switch
              aria-label={`${group.label}：${group.permission}`}
              checked={isChecked(policy.decision)}
              onCheckedChange={(next) => requestToggle(group, policy, next)}
            />
          )}
        </div>
      </div>
    )
  }

  return (
    <ManagementPage
      title="权限管理"
      backTo="/settings"
      actions={
        <Button
          variant="quiet"
          className={styles.resetButton!}
          busy={resetting}
          busyLabel="重置中…"
          onClick={() => void resetDefaults()}
        >
          重置默认
        </Button>
      }
    >
      <div data-testid="permissions-page" className={query.data ? styles.cardFill! : undefined}>
        {query.isPending ? <StudioLoading label="正在读取权限策略…" /> : null}
        {query.isError ? <StudioError error={query.error} onRetry={() => void query.refetch()} /> : null}
        {query.data ? <ResourceCard title="能力权限">{GROUPS.map(renderGroup)}</ResourceCard> : null}
      </div>
      <ConfirmModal
        open={pendingAllow !== null}
        title="允许高风险权限？"
        confirmLabel="允许"
        onCancel={() => setPendingAllow(null)}
        onConfirm={() => {
          if (pendingAllow === null) return
          const request = pendingAllow
          setPendingAllow(null)
          void change(request.capability, 'allow', request.rowVersion)
        }}
      >
        <p>该更改会扩大本机应用或外部进程的能力范围，只影响之后的工具调用。</p>
      </ConfirmModal>
    </ManagementPage>
  )
}
