import React from 'react'
import { X } from 'lucide-react'
import { Banner, Button, Switch } from '@agent2live/ui-kit'
import type { PetMonitorSettings, PetTaskDto } from '../../api'
import styles from './AgentStatusPanel.module.scss'

const STATUS_LABEL: Record<PetTaskDto['status'], string> = {
  working: '执行中',
  waiting: '等待中',
  completed: '已完成',
  failed: '已失败',
  cancelled: '已取消',
  unknown: '未知'
}

export interface AgentStatusPanelProps {
  available: boolean
  items: PetTaskDto[]
  settings: PetMonitorSettings | null
  busy: boolean
  error: string | null
  onStatusBarChange(enabled: boolean): void
  onCompleteAlertChange(enabled: boolean): void
  onClose(): void
}

/** 任务面板只读取投影与设置，不提供启动、停止或审批入口。 */
export const AgentStatusPanel: React.FC<AgentStatusPanelProps> = ({
  available,
  items,
  settings,
  busy,
  error,
  onStatusBarChange,
  onCompleteAlertChange,
  onClose
}) => (
  <section className={styles.panel!} data-pet-panel="status" data-interactive="true" aria-label="任务状态">
    <header className={styles.header!}>
      <h2 className={styles.title!}>任务状态</h2>
      <Button size="icon" variant="quiet" aria-label="收起任务状态" onClick={onClose}>
        <X size={16} aria-hidden="true" />
      </Button>
    </header>
    {error === null ? null : (
      <Banner tone="danger" title="设置失败">
        {error}
      </Banner>
    )}
    <div className={styles.body!}>
      {!available ? (
        <p className={styles.empty!}>任务状态暂不可用</p>
      ) : items.length === 0 ? (
        <p className={styles.empty!}>空闲</p>
      ) : (
        <ul className={styles.list!}>
          {items.map((item) => (
            <li key={item.id} className={styles.item!}>
              <span className={styles.dot!} data-status={item.status} aria-hidden="true" />
              <span className={styles.label!}>{item.projectLabel}</span>
              <span className={styles.activity!}>{item.activityLabel ?? STATUS_LABEL[item.status]}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
    <footer className={styles.footer!}>
      <label className={styles.setting!}>
        <span>头顶任务条</span>
        <Switch
          aria-label="头顶任务条"
          checked={settings?.statusBarEnabled ?? false}
          busy={busy}
          onCheckedChange={onStatusBarChange}
        />
      </label>
      <label className={styles.setting!}>
        <span>完成提醒</span>
        <Switch
          aria-label="完成提醒"
          checked={settings?.completeAlertEnabled ?? false}
          busy={busy}
          onCheckedChange={onCompleteAlertChange}
        />
      </label>
    </footer>
  </section>
)
