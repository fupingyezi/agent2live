import React from 'react'
import { useParams } from 'react-router-dom'
import { Button, InlineNotice, type EmptyProps } from '@agent2live/ui-kit'
import {
  ConfirmReplacePetModal,
  PetPreview,
  PetSettingsForm,
  usePetSettings,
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
  scale: number
  onPreviewStatusChange(status: PetPreviewStatus): void
}

const PreviewPanel: React.FC<PreviewPanelProps> = ({ runtimeQuery, scale, onPreviewStatusChange }) => (
  <section className={styles.previewPanel}>
    <header className={styles.previewHeader}>桌面预览</header>
    {runtimeQuery.isPending ? <StudioLoading label="正在准备模型预览…" /> : null}
    {runtimeQuery.isError ? (
      <StudioError error={runtimeQuery.error} onRetry={() => void runtimeQuery.refetch()} />
    ) : null}
    {runtimeQuery.data ? (
      <PetPreview runtime={runtimeQuery.data} scale={scale} onStatusChange={onPreviewStatusChange} />
    ) : null}
  </section>
)

const PetSettingsView: React.FC<PetSettingsViewProps> = ({
  settings,
  previewStatus,
  onPreviewStatusChange
}) => {
  const { pet, current, runtimeQuery, scale, name, busy, error, notice } = settings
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
        breadcrumb={`桌宠 / ${pet.name}`}
        actions={
          <Button
            busy={busy}
            busyLabel="正在启用…"
            disabled={pet.enabled}
            onClick={() => settings.setConfirmOpen(true)}
          >
            {pet.enabled ? '已启用' : '启用桌宠'}
          </Button>
        }
      />
      <div className={styles.layout}>
        <PreviewPanel
          runtimeQuery={runtimeQuery}
          scale={scale}
          onPreviewStatusChange={onPreviewStatusChange}
        />
        <div>
          {error === null ? null : <InlineNotice tone="danger">{error}</InlineNotice>}
          {notice === null ? null : <InlineNotice tone="warning">{notice}</InlineNotice>}
          <PetSettingsForm
            pet={pet}
            personaName={runtimeQuery.data?.personaName ?? null}
            personaSummary={runtimeQuery.data?.personaSummary ?? null}
            runtimeState={runtimeState}
            scale={scale}
            name={name}
            busy={busy}
            onNameChange={settings.setName}
            onSaveName={() => void settings.savePet({ name: name.trim() })}
            onScaleChange={settings.setScale}
            onScaleCommit={(value) => void settings.savePet({ window: { ...pet.window, scale: value } })}
            onClickThroughChange={(checked) =>
              void settings.savePet({ window: { ...pet.window, scale, clickThrough: checked } })
            }
          />
        </div>
      </div>
      {settings.confirmOpen ? (
        <ConfirmReplacePetModal
          target={pet}
          current={current}
          busy={busy}
          onClose={() => settings.setConfirmOpen(false)}
          onConfirm={settings.enable}
        />
      ) : null}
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
