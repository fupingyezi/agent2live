import React from 'react'
import { Button } from '@agent2live/ui-kit'
import type { ExternalTaskSource } from '@agent2live/contracts'
import type { PetHookSourceStatus } from '@desktop/shared'
import styles from './HookInstallationRow.module.scss'

export interface HookInstallationRowProps {
  source: ExternalTaskSource
  status: PetHookSourceStatus
  busy: boolean
  disabled: boolean
  onInstall(): void
  onUninstall(): void
}

const SOURCE_LABEL: Record<ExternalTaskSource, string> = {
  claude: 'Claude Code',
  codex: 'Codex CLI'
}

const REASON_TEXT: Record<string, string> = {
  PLATFORM_UNSUPPORTED: '当前平台暂不支持',
  HOOK_TRUST_REQUIRED: '等待在 CLI 中审核',
  CONFIG_INVALID: 'CLI 配置无法解析',
  CONFIG_MISSING: 'CLI 配置缺失',
  CONFIG_UNREADABLE: 'CLI 配置无法读取',
  CONFIG_CONFLICT: '配置被其他程序修改，请重试',
  CONFIG_CLEANUP_FAILED: '配置清理失败',
  PARTIAL_INSTALL: '配置不完整',
  COMMAND_STALE: '监听命令已过期',
  INSTALL_RECORD_MISSING: '链接记录缺失',
  REPORTER_MISSING: '缺少监听组件',
  SOURCE_SYNC_FAILED: '本地服务未连接，请重试',
  REVOKE_PENDING: '将在本地服务连接后完成取消链接',
  AWAITING_SIGNAL: '等待验证'
}

function reasonText(code: string | null): string | null {
  if (code === null) return null
  return REASON_TEXT[code] ?? '监听状态异常'
}

function statusCopy(
  source: ExternalTaskSource,
  status: PetHookSourceStatus
): { label: string; detail: string | null } {
  switch (status.status) {
    case 'unsupported':
      return { label: '不支持', detail: reasonText(status.reasonCode) ?? '当前平台暂不支持' }
    case 'not_installed':
      return {
        label: '未链接',
        detail: status.reasonCode === 'REVOKE_PENDING' ? reasonText(status.reasonCode) : null
      }
    case 'pending_trust':
      return {
        label: '等待审核',
        detail:
          status.reasonCode === 'HOOK_TRUST_REQUIRED' && source === 'codex'
            ? '在 Codex 中运行 /hooks 完成审核'
            : reasonText(status.reasonCode)
      }
    case 'installed':
      return { label: '等待验证', detail: '启动一次 CLI 会话后生效' }
    case 'active':
      return { label: '监听中', detail: null }
    case 'error':
      return { label: '需要处理', detail: reasonText(status.reasonCode) ?? '监听配置异常' }
  }
}

export const HookInstallationRow: React.FC<HookInstallationRowProps> = ({
  source,
  status,
  busy,
  disabled,
  onInstall,
  onUninstall
}) => {
  const copy = statusCopy(source, status)
  const canInstall =
    status.status === 'not_installed' || status.status === 'error' || status.status === 'unsupported'
  const canUninstall =
    status.status === 'pending_trust' ||
    status.status === 'installed' ||
    status.status === 'active' ||
    status.status === 'error'
  const installDisabled = disabled || busy || status.status === 'unsupported'
  const uninstallDisabled = disabled || busy
  return (
    <div className={styles.row} data-hook-source={source}>
      <span className={styles.copy}>
        <span className={styles.title}>
          <strong>{SOURCE_LABEL[source]}</strong>
          <span className={styles.state} data-state={status.status}>
            {copy.label}
          </span>
        </span>
        {copy.detail === null ? null : <small className={styles.detail}>{copy.detail}</small>}
      </span>
      <span className={styles.actions}>
        {canInstall ? (
          <Button
            size="sm"
            variant="secondary"
            disabled={installDisabled}
            busy={busy}
            busyLabel="处理中…"
            onClick={onInstall}
          >
            {status.status === 'error' ? '修复' : '链接'}
          </Button>
        ) : null}
        {canUninstall ? (
          <Button
            size="sm"
            variant="quiet"
            disabled={uninstallDisabled}
            busy={busy && !canInstall}
            busyLabel="处理中…"
            onClick={onUninstall}
          >
            取消链接
          </Button>
        ) : null}
      </span>
    </div>
  )
}
