import { PetTasks } from '@renderer/shared'
import React from 'react'
import { RefreshCw, X } from 'lucide-react'
import { Banner, Button, Icon, Switch, TabList } from '@agent2live/ui-kit'
import type { PetMonitorSettings, PetTaskDto } from '../../api'
import { TASK_PANEL_STATUS_LABEL, TASK_SOURCE_LABEL, formatTaskClock, taskRowTime } from '../task-display'
import styles from './AgentStatusPanel.module.scss'

export interface AgentStatusPanelProps {
  petId?: string
  available: boolean
  items: PetTaskDto[]
  lastSyncedAt: string | null
  settings: PetMonitorSettings | null
  busy: boolean
  error: string | null
  style?: React.CSSProperties | undefined
  onRefresh(): void
  onStatusBarChange(enabled: boolean): void
  onCompleteAlertChange(enabled: boolean): void
  onClose(): void
  onOpenSettings(): void
}

/** 任务行：状态点、来源、状态与时长，以及项目与动作说明。 */
const StatusTaskList: React.FC<{ items: PetTaskDto[] }> = ({ items }) => (
  <ul className={styles.list!}>
    {items.map((item, index) => (
      <li key={item.id} className={styles.item!} data-active={index === 0 ? 'true' : undefined}>
        <div className={styles.itemTop!}>
          <span className={styles.dot!} data-status={item.status} aria-hidden="true" />
          <span className={styles.agent!}>{TASK_SOURCE_LABEL[item.source]}</span>
          <span className={styles.project!}>· {item.projectLabel}</span>
          <span className={styles.state!}>{TASK_PANEL_STATUS_LABEL[item.status]}</span>
          <span className={styles.time!}>{taskRowTime(item)}</span>
        </div>
        {item.activityLabel === null ? null : <div className={styles.action!}>{item.activityLabel}</div>}
      </li>
    ))}
  </ul>
)

/** 底部设置区：两个开关加监听状态与打开 Studio 入口。 */
const StatusFooter: React.FC<{
  available: boolean
  lastSyncedAt: string | null
  settings: PetMonitorSettings | null
  busy: boolean
  onStatusBarChange(enabled: boolean): void
  onCompleteAlertChange(enabled: boolean): void
  onOpenSettings(): void
}> = ({
  available,
  lastSyncedAt,
  settings,
  busy,
  onStatusBarChange,
  onCompleteAlertChange,
  onOpenSettings
}) => (
  <footer className={styles.footer!}>
    <label className={styles.setting!}>
      <span>显示头顶任务条</span>
      <Switch
        aria-label="显示头顶任务条"
        checked={settings?.statusBarEnabled ?? false}
        busy={busy}
        onCheckedChange={onStatusBarChange}
      />
    </label>
    <label className={styles.setting!}>
      <span>任务完成提醒</span>
      <Switch
        aria-label="任务完成提醒"
        checked={settings?.completeAlertEnabled ?? false}
        busy={busy}
        onCheckedChange={onCompleteAlertChange}
      />
    </label>
    <div className={styles.meta!}>
      <span className={styles.metaDot!} data-on={available ? 'true' : 'false'} aria-hidden="true" />
      <span className={styles.metaText!}>
        {available ? '监听已开启' : '监听未开启'}
        {lastSyncedAt === null ? '' : ` · 最后更新 ${formatTaskClock(lastSyncedAt)}`}
      </span>
      <Button size="sm" variant="quiet" className={styles.studioLink!} onClick={onOpenSettings}>
        打开 Studio
      </Button>
    </div>
  </footer>
)

interface TaskHeaderProps {
  mine: boolean
  setMine(mine: boolean): void
  hasOwner: boolean
  busy: boolean
  onRefresh(): void
  onClose(): void
}

const TaskHeader: React.FC<TaskHeaderProps> = ({ mine, setMine, hasOwner, busy, onRefresh, onClose }) => (
  <header className={styles.header!}>
    <div className={styles.heading!}>
      <h2 className={styles.title!}>任务与状态</h2>
      <TabList
        variant="segmented"
        label="任务视图"
        value={mine ? 'mine' : 'external'}
        onValueChange={(value) => setMine(value === 'mine')}
        items={[
          { id: 'mine', label: '我的待办', disabled: !hasOwner },
          { id: 'external', label: '外部任务' }
        ]}
      />
    </div>
    <div className={styles.actions!}>
      {!mine ? (
        <Icon
          interactive
          size={22}
          glyphSize={14}
          tone="secondary"
          aria-label="刷新"
          disabled={busy}
          onClick={onRefresh}
        >
          <RefreshCw size={14} aria-hidden="true" />
        </Icon>
      ) : null}
      <Icon interactive size={22} glyphSize={14} tone="secondary" aria-label="收起任务状态" onClick={onClose}>
        <X size={14} aria-hidden="true" />
      </Icon>
    </div>
  </header>
)

/** 个人待办和外部任务分开显示，外部任务只读。 */
export const AgentStatusPanel: React.FC<AgentStatusPanelProps> = ({
  petId,
  available,
  items,
  lastSyncedAt,
  settings,
  busy,
  error,
  style,
  onRefresh,
  onStatusBarChange,
  onCompleteAlertChange,
  onClose,
  onOpenSettings
}) => {
  const [mine, setMine] = React.useState(false)
  const owner = petId ?? settings?.petId
  return (
    <section
      className={styles.panel!}
      data-pet-panel="status"
      data-interactive="true"
      aria-label="任务状态"
      {...(style === undefined ? {} : { style })}
    >
      <TaskHeader
        mine={mine}
        setMine={setMine}
        hasOwner={Boolean(owner)}
        busy={busy}
        onRefresh={onRefresh}
        onClose={onClose}
      />
      {mine && owner ? (
        <div className={styles.body!}>
          <PetTasks key={owner} petId={owner} />
        </div>
      ) : (
        <>
          {error === null ? null : (
            <Banner tone="danger" title="设置失败">
              {error}
            </Banner>
          )}
          <div className={styles.body!}>
            {!available ? (
              <p className={styles.empty!}>任务状态暂不可用</p>
            ) : items.length === 0 ? (
              <p className={styles.empty!}>暂无任务</p>
            ) : (
              <StatusTaskList items={items} />
            )}
          </div>
          <StatusFooter
            available={available}
            lastSyncedAt={lastSyncedAt}
            settings={settings}
            busy={busy}
            onStatusBarChange={onStatusBarChange}
            onCompleteAlertChange={onCompleteAlertChange}
            onOpenSettings={onOpenSettings}
          />
        </>
      )}
    </section>
  )
}
