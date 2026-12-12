import React from 'react'
import { useQuery } from '@tanstack/react-query'
import { ChevronRight, Info, ShieldCheck } from 'lucide-react'
import { type EmptyProps } from '@agent2live/ui-kit'
import {
  ManagementPage,
  ResourceCard,
  ResourceRow,
  StatusChip,
  getAbout,
  listPermissionPolicies
} from '@studio/agent-management'
import styles from './SettingsPage.module.scss'

const AboutRow: React.FC<EmptyProps> = () => {
  const query = useQuery({
    queryKey: ['system', 'about'],
    queryFn: ({ signal }) => getAbout(signal)
  })
  return (
    <ResourceRow
      icon={<Info size={18} strokeWidth={1.5} aria-hidden="true" />}
      name="关于"
      meta="版本、许可证与项目地址"
      chips={query.data ? <StatusChip label={`v${query.data.appVersion}`} tone="neutral" /> : null}
      href="/settings/about"
      actions={
        <span className={styles.chevron!} aria-hidden="true">
          <ChevronRight size={18} strokeWidth={1.5} />
        </span>
      }
    />
  )
}

const PermissionsRow: React.FC<EmptyProps> = () => {
  const query = useQuery({
    queryKey: ['system', 'permission-policies'],
    queryFn: ({ signal }) => listPermissionPolicies(signal)
  })
  const commandsDenied = query.data?.some(
    (policy) => policy.capability === 'commands' && policy.decision === 'deny'
  )
  return (
    <ResourceRow
      icon={<ShieldCheck size={18} strokeWidth={1.5} aria-hidden="true" />}
      name="权限管理"
      meta="文件、命令、网络等能力开关"
      chips={commandsDenied ? <StatusChip label="命令已关闭" tone="warning" /> : null}
      href="/settings/permissions"
      actions={
        <span className={styles.chevron!} aria-hidden="true">
          <ChevronRight size={18} strokeWidth={1.5} />
        </span>
      }
    />
  )
}

export const SettingsPage: React.FC<EmptyProps> = () => (
  <ManagementPage title="设置">
    <div data-testid="settings-page">
      <ResourceCard title="设置">
        <AboutRow />
        <PermissionsRow />
      </ResourceCard>
    </div>
  </ManagementPage>
)
