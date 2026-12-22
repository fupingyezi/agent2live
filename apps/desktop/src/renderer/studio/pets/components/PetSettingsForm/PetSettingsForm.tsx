import React from 'react'
import { Link } from 'react-router-dom'
import { Avatar, Button, InlineNotice, Input, Slider, Switch } from '@agent2live/ui-kit'
import type { ExternalTaskSource } from '@agent2live/contracts'
import type { PetHookSourceStatus } from '@desktop/shared'
import { useAssetUrl } from '@studio/hooks'
import type { PetDto, PetMonitorSettings } from '../../api'
import { HookInstallationRow } from '../HookInstallationRow'
import { PetSettingsGroup } from '../PetSettingsGroup'
import styles from './PetSettingsForm.module.scss'

export interface PetSettingsFormProps {
  pet: PetDto
  personaName: string | null
  personaVersionId: string | null
  personaSummary: string | null
  runtimeState: 'loading' | 'ready' | 'error'
  scale: number
  name: string
  busy: boolean
  onNameChange(name: string): void
  onSaveName(): void
  onScaleChange(scale: number): void
  onScaleCommit(scale: number): void
  onClickThroughChange(enabled: boolean): void
  monitorSettings: PetMonitorSettings | null
  monitorBusy: boolean
  onStatusBarChange(enabled: boolean): void
  onCompleteAlertChange(enabled: boolean): void
  hookStatuses: PetHookSourceStatus[]
  hookBusySource: ExternalTaskSource | null
  hookError: string | null
  onInstallHook(source: ExternalTaskSource): void
  onUninstallHook(source: ExternalTaskSource): void
}

interface SettingRowProps {
  label: string
  children: React.ReactNode
}

const SettingRow: React.FC<SettingRowProps> = ({ label, children }) => (
  <div className={styles.row}>
    <span className={styles.rowLabel}>{label}</span>
    <span className={styles.rowControl}>{children}</span>
  </div>
)

const BasicSettings: React.FC<PetSettingsFormProps> = (props) => {
  const avatar = useAssetUrl(props.pet.avatarAssetId)
  return (
    <PetSettingsGroup title="基本信息">
      <SettingRow label="角色头像">
        <Avatar
          {...(avatar.url === null ? {} : { src: avatar.url })}
          name={props.pet.name}
          alt={props.pet.name}
          size={48}
        />
      </SettingRow>
      <SettingRow label="桌宠名称">
        <Input value={props.name} maxLength={100} onValueChange={props.onNameChange} aria-label="桌宠名称" />
        <Button
          size="sm"
          variant="secondary"
          disabled={props.busy || props.name.trim().length === 0 || props.name.trim() === props.pet.name}
          onClick={props.onSaveName}
        >
          保存
        </Button>
      </SettingRow>
      <SettingRow label="模型">
        <span className={styles.value}>Live2D</span>
      </SettingRow>
    </PetSettingsGroup>
  )
}

const WindowSettings: React.FC<PetSettingsFormProps> = (props) => (
  <PetSettingsGroup title="窗口与交互">
    <SettingRow label="窗口大小">
      <Slider
        aria-label="桌宠缩放"
        min={50}
        max={200}
        step={5}
        value={Math.round(props.scale * 100)}
        onValueChange={(value) => props.onScaleChange(value / 100)}
        onValueCommit={(value) => props.onScaleCommit(value / 100)}
      />
    </SettingRow>
    <SettingRow label="鼠标穿透">
      <Switch
        aria-label="鼠标穿透"
        checked={props.pet.window.clickThrough}
        onCheckedChange={props.onClickThroughChange}
      />
    </SettingRow>
  </PetSettingsGroup>
)

const RuntimeSettings: React.FC<PetSettingsFormProps> = (props) => (
  <>
    <PetSettingsGroup title="人格与聊天">
      <SettingRow label="人格来源">
        <span className={styles.persona}>
          <strong>{props.personaName ?? '待接入'}</strong>
          <small>角色设定 · {props.personaVersionId === null ? '版本待接入' : '版本已绑定'}</small>
          {props.personaSummary === null ? null : <small>{props.personaSummary}</small>}
        </span>
      </SettingRow>
      <SettingRow label="聊天模型">
        <span className={styles.value}>尚未配置</span>
      </SettingRow>
    </PetSettingsGroup>
    <PetSettingsGroup title="任务与记录" description="链接会修改对应 CLI 的用户配置。">
      <SettingRow label="聊天记录">
        <Link className={styles.link} to={`/pets/${props.pet.id}/chat`}>
          查看
        </Link>
      </SettingRow>
      <SettingRow label="记忆">
        <Link className={styles.link} to={`/pets/${props.pet.id}/memory`}>
          查看
        </Link>
      </SettingRow>
      <SettingRow label="显示头顶任务条">
        <Switch
          aria-label="显示头顶任务条"
          checked={props.monitorSettings?.statusBarEnabled ?? false}
          busy={props.monitorBusy}
          disabled={props.monitorSettings === null}
          onCheckedChange={props.onStatusBarChange}
        />
      </SettingRow>
      <SettingRow label="任务完成提醒">
        <Switch
          aria-label="任务完成提醒"
          checked={props.monitorSettings?.completeAlertEnabled ?? false}
          busy={props.monitorBusy}
          disabled={props.monitorSettings === null}
          onCheckedChange={props.onCompleteAlertChange}
        />
      </SettingRow>
      {props.hookError === null ? null : (
        <div className={styles.hookNotice}>
          <InlineNotice tone="danger">{props.hookError}</InlineNotice>
        </div>
      )}
      {(['claude', 'codex'] as const).map((source) => (
        <HookInstallationRow
          key={source}
          source={source}
          status={
            props.hookStatuses.find((item) => item.source === source) ?? {
              source,
              status: 'not_installed',
              reasonCode: null
            }
          }
          busy={props.hookBusySource === source}
          disabled={props.hookBusySource !== null}
          onInstall={() => props.onInstallHook(source)}
          onUninstall={() => props.onUninstallHook(source)}
        />
      ))}
    </PetSettingsGroup>
    <PetSettingsGroup title="诊断">
      <SettingRow label="模型状态">
        <span className={styles.value}>{modelState(props)}</span>
      </SettingRow>
    </PetSettingsGroup>
  </>
)

function modelState(props: PetSettingsFormProps): string {
  if (props.runtimeState === 'error') return '预览不可用'
  if (props.runtimeState === 'loading') return '正在检查模型'
  if (props.busy) return '正在保存'
  return props.pet.enabled ? '桌宠已启用' : '已绑定，未运行'
}

export const PetSettingsForm: React.FC<PetSettingsFormProps> = (props) => (
  <div className={styles.settings}>
    <BasicSettings {...props} />
    <WindowSettings {...props} />
    <RuntimeSettings {...props} />
  </div>
)
