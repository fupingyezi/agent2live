import React from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { ChevronLeft } from 'lucide-react'
import { Button, ConfirmModal, Icon, InlineNotice, type EmptyProps } from '@agent2live/ui-kit'
import {
  ConfirmReplacePetModal,
  PetPreview,
  PetSettingsForm,
  usePetSettings,
  useTaskSourceHooks,
  type PetDto,
  type PetPreviewStatus
} from '@studio/pets'
import { StudioError, StudioLoading, StudioPageTopbar } from '@studio/components'
import styles from './PetSettingsPage.module.scss'

interface PetSettingsViewProps {
  settings: ReturnType<typeof usePetSettings>
  previewStatus: PetPreviewStatus
  onPreviewStatusChange(status: PetPreviewStatus): void
}

interface PreviewPanelProps {
  runtimeQuery: PetSettingsViewProps['settings']['runtimeQuery']
  onPreviewStatusChange(status: PetPreviewStatus): void
}

const PreviewPanel: React.FC<PreviewPanelProps> = ({ runtimeQuery, onPreviewStatusChange }) => (
  <section className={styles.previewPanel}>
    <header className={styles.previewHeader}>模型预览</header>
    {runtimeQuery.isPending ? <StudioLoading label="正在准备模型预览…" /> : null}
    {runtimeQuery.isError ? (
      <StudioError error={runtimeQuery.error} onRetry={() => void runtimeQuery.refetch()} />
    ) : null}
    {runtimeQuery.data ? (
      <PetPreview runtime={runtimeQuery.data} onStatusChange={onPreviewStatusChange} />
    ) : null}
  </section>
)

interface PetActivationConfirmProps {
  settings: PetSettingsViewProps['settings']
}

const PetActivationConfirm: React.FC<PetActivationConfirmProps> = ({ settings }) => {
  const { pet, current, busy, confirmOpen } = settings
  if (pet === undefined || !confirmOpen) return null
  if (pet.enabled) {
    return (
      <ConfirmModal
        open
        title="取消启用桌宠"
        confirmLabel="取消启用"
        busy={busy}
        onCancel={() => settings.setConfirmOpen(false)}
        onConfirm={() => void settings.disable()}
      >
        取消后桌宠会从桌面移除，下次启动不再自动打开。
      </ConfirmModal>
    )
  }
  return (
    <ConfirmReplacePetModal
      target={pet}
      current={current}
      busy={busy}
      onClose={() => settings.setConfirmOpen(false)}
      onConfirm={settings.enable}
    />
  )
}

interface PetSettingsActionsProps {
  settings: PetSettingsViewProps['settings']
  pet: PetDto
  updateAvailable: boolean
}

const PetSettingsActions: React.FC<PetSettingsActionsProps> = ({ settings, pet, updateAvailable }) => (
  <>
    {updateAvailable ? (
      <Button
        variant="secondary"
        busy={settings.updateBusy}
        busyLabel="正在更新…"
        disabled={settings.busy}
        onClick={() => void settings.updateModel()}
      >
        更新
      </Button>
    ) : null}
    <Button
      busy={settings.busy}
      busyLabel={pet.enabled ? '正在取消…' : '正在启用…'}
      onClick={() => settings.setConfirmOpen(true)}
    >
      {pet.enabled ? '取消启用' : '启用桌宠'}
    </Button>
  </>
)

const PetSettingsFormSection: React.FC<{
  settings: PetSettingsViewProps['settings']
  pet: PetDto
  runtimeState: 'loading' | 'ready' | 'error'
}> = ({ settings, pet, runtimeState }) => {
  const taskHooks = useTaskSourceHooks()
  const { scale, name } = settings
  return (
    <PetSettingsForm
      pet={pet}
      personaName={settings.runtimeQuery.data?.personaName ?? null}
      personaVersionId={settings.runtimeQuery.data?.personaVersionId ?? null}
      personaSummary={settings.runtimeQuery.data?.personaSummary ?? null}
      runtimeState={runtimeState}
      scale={scale}
      name={name}
      busy={settings.busy}
      onNameChange={settings.setName}
      onSaveName={() => void settings.savePet({ name: name.trim() })}
      onScaleChange={settings.setScale}
      onScaleCommit={(value) => void settings.savePet({ window: { ...pet.window, scale: value } })}
      onClickThroughChange={(checked) =>
        void settings.savePet({ window: { ...pet.window, scale, clickThrough: checked } })
      }
      monitorSettings={settings.monitorSettings}
      monitorBusy={settings.monitorBusy}
      onStatusBarChange={(enabled) => void settings.saveMonitorSettings({ statusBarEnabled: enabled })}
      onCompleteAlertChange={(enabled) =>
        void settings.saveMonitorSettings({ completeAlertEnabled: enabled })
      }
      hookStatuses={taskHooks.statuses}
      hookBusySource={taskHooks.busySource}
      hookError={taskHooks.error}
      onInstallHook={(source) => void taskHooks.install(source)}
      onUninstallHook={(source) => void taskHooks.uninstall(source)}
    />
  )
}

const PetSettingsView: React.FC<PetSettingsViewProps> = ({
  settings,
  previewStatus,
  onPreviewStatusChange
}) => {
  const navigate = useNavigate()
  const { pet, runtimeQuery, error, notice } = settings
  if (pet === undefined) return null
  const runtimeState =
    runtimeQuery.data === undefined
      ? runtimeQuery.isError
        ? 'error'
        : 'loading'
      : previewStatus === 'error'
        ? 'error'
        : previewStatus === 'loading'
          ? 'loading'
          : 'ready'
  return (
    <div className="studio-page-frame">
      <StudioPageTopbar
        title={`桌宠 / ${pet.name}`}
        leading={
          <Icon
            interactive
            label="返回桌宠"
            size={26}
            glyphSize={15}
            strokeWidth={3.2}
            className={styles.back ?? ''}
            data-testid="pet-settings-back"
            onClick={() => navigate('/pets')}
          >
            <ChevronLeft aria-hidden="true" />
          </Icon>
        }
        actions={
          <PetSettingsActions
            settings={settings}
            pet={pet}
            updateAvailable={runtimeQuery.data?.updateAvailable === true}
          />
        }
      />
      <div className={styles.layout}>
        <PreviewPanel runtimeQuery={runtimeQuery} onPreviewStatusChange={onPreviewStatusChange} />
        <div>
          {error === null ? null : <InlineNotice tone="danger">{error}</InlineNotice>}
          {notice === null ? null : <InlineNotice tone="warning">{notice}</InlineNotice>}
          <PetSettingsFormSection settings={settings} pet={pet} runtimeState={runtimeState} />
        </div>
      </div>
      <PetActivationConfirm settings={settings} />
    </div>
  )
}

export const PetSettingsPage: React.FC<EmptyProps> = () => {
  const { id = '' } = useParams()
  const settings = usePetSettings(id)
  const { petQuery, pet } = settings
  const [previewStatus, setPreviewStatus] = React.useState<PetPreviewStatus>('loading')

  React.useEffect(() => {
    setPreviewStatus('loading')
  }, [settings.runtimeQuery.data?.modelUrl])

  if (petQuery.isPending) return <StudioLoading label="正在加载桌宠设置…" />
  if (petQuery.isError) {
    return <StudioError error={petQuery.error} onRetry={() => void petQuery.refetch()} />
  }
  if (pet === undefined) {
    return <StudioError error={new Error('桌宠不存在')} />
  }

  return (
    <PetSettingsView
      settings={settings}
      previewStatus={previewStatus}
      onPreviewStatusChange={setPreviewStatus}
    />
  )
}
