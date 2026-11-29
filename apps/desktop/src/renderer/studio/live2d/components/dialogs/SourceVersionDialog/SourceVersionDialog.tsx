import React from 'react'
import type { ArtVersionDto } from '@studio/api'
import { formatDateTime } from '@studio/format'
import { Button, Dialog, InlineNotice } from '@agent2live/design-system'
import type { Live2DProjectVersionDto } from '../../../api/types'
import { resolveSourceSwitch, sourceSwitchRequest, type SourceSwitchDecision } from './source-switch'
import styles from './SourceVersionDialog.module.scss'

export interface SourceVersionDialogProps {
  open: boolean
  currentSourceArtVersionId: string
  activeArtVersion: ArtVersionDto | null
  historicalVersions: Live2DProjectVersionDto[]
  projectRowVersion: number
  busy: boolean
  error: string | null
  loading?: boolean
  existingVersionId?: string | null
  onCancel(): void
  onOpenExisting(versionId: string): void
  onCreate(artVersionId: string, allowDuplicateSource: boolean): void
}

export const SourceVersionDialog: React.FC<SourceVersionDialogProps> = ({
  open,
  currentSourceArtVersionId,
  activeArtVersion,
  historicalVersions,
  projectRowVersion,
  busy,
  error,
  loading = false,
  existingVersionId = null,
  onCancel,
  onOpenExisting,
  onCreate
}) => {
  const [duplicateConfirmed, setDuplicateConfirmed] = React.useState(false)

  React.useEffect(() => {
    if (open) setDuplicateConfirmed(false)
  }, [open, activeArtVersion?.id, projectRowVersion])

  const baseDecision = React.useMemo(
    () =>
      resolveSourceSwitch({
        currentSourceArtVersionId,
        activeArtVersionId: activeArtVersion?.id ?? null,
        historicalVersions
      }),
    [currentSourceArtVersionId, activeArtVersion?.id, historicalVersions]
  )

  const matchedVersionId =
    existingVersionId ?? (baseDecision.kind === 'open-existing' ? baseDecision.versionId : null)

  const decision: SourceSwitchDecision =
    duplicateConfirmed && activeArtVersion
      ? {
          kind: 'ask-create',
          artVersionId: activeArtVersion.id,
          ...(matchedVersionId ? { duplicateVersionId: matchedVersionId } : {})
        }
      : matchedVersionId && activeArtVersion
        ? { kind: 'open-existing', versionId: matchedVersionId, artVersionId: activeArtVersion.id }
        : baseDecision

  const currentVersion = historicalVersions.find(
    (candidate) => candidate.sourceArtVersionId === currentSourceArtVersionId
  )
  const existingVersion = historicalVersions.find((candidate) => candidate.id === matchedVersionId)

  const statusText = !activeArtVersion
    ? '美术项目还没有活动立绘版本，暂时没有可以切换的来源。'
    : decision.kind === 'keep'
      ? '当前 Live2D 版本已经使用活动来源立绘，不需要切换。'
      : duplicateConfirmed && matchedVersionId
        ? '同一来源立绘已经有 Live2D 版本，继续会创建一个新的副本。'
        : decision.kind === 'open-existing'
          ? '该来源立绘已经有 Live2D 版本，建议直接打开它。'
          : '该来源立绘还没有 Live2D 版本，将创建一个新的版本。'

  const handleOpenExisting = () => {
    if (busy) return
    const request = sourceSwitchRequest(decision)
    if (request?.kind === 'open') onOpenExisting(request.versionId)
  }

  const handleCreate = () => {
    if (busy) return
    if (decision.kind === 'open-existing') {
      setDuplicateConfirmed(true)
      return
    }
    const request = sourceSwitchRequest(decision, duplicateConfirmed)
    if (!request || request.kind !== 'create') return
    onCreate(request.payload.sourceArtVersionId, request.payload.allowDuplicateSource)
  }

  const footer = (
    <>
      {!loading && decision.kind === 'open-existing' ? (
        <Button variant="primary" disabled={busy} onClick={handleOpenExisting}>
          打开已有 Live2D 版本
        </Button>
      ) : null}
      {!loading && decision.kind !== 'keep' && activeArtVersion ? (
        <Button
          variant={decision.kind === 'ask-create' ? 'primary' : 'secondary'}
          disabled={busy}
          onClick={handleCreate}
        >
          创建新的 Live2D 版本
        </Button>
      ) : null}
      <Button variant="quiet" disabled={busy} onClick={onCancel}>
        取消
      </Button>
    </>
  )

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !busy) onCancel()
      }}
      title="切换来源立绘"
      description="打开已有版本不会修改任何内容；创建会得到独立的 Live2D 版本。"
      busy={busy}
      showClose={false}
      footer={footer}
    >
      <div className={styles['content']!} data-testid="source-switch-dialog">
        {loading ? (
          <p role="status" className={styles['status']!}>
            正在读取来源立绘…
          </p>
        ) : (
          <>
            <dl className={styles['summary']!}>
              <div className={styles['row']!} data-testid="source-current">
                <dt>当前来源</dt>
                <dd>
                  {currentVersion
                    ? `来源立绘 第 ${currentVersion.sourceArtVersionNumber} 版`
                    : '来源立绘（历史记录不可用）'}
                </dd>
                {currentVersion ? (
                  <dd className={styles['meta']!}>
                    Live2D 第 {currentVersion.versionNumber} 版 · 更新于{' '}
                    {formatDateTime(currentVersion.updatedAt)}
                  </dd>
                ) : null}
              </div>
              {activeArtVersion ? (
                <div className={styles['row']!} data-testid="source-target">
                  <dt>目标来源</dt>
                  <dd>来源立绘 第 {activeArtVersion.versionNumber} 版</dd>
                  <dd className={styles['meta']!}>确认于 {formatDateTime(activeArtVersion.createdAt)}</dd>
                </div>
              ) : null}
              {existingVersion ? (
                <div className={styles['row']!} data-testid="source-existing">
                  <dt>已有 Live2D 版本</dt>
                  <dd>Live2D 第 {existingVersion.versionNumber} 版</dd>
                  <dd className={styles['meta']!}>{formatDateTime(existingVersion.updatedAt)} 更新</dd>
                </div>
              ) : null}
            </dl>
            <p className={styles['status']!}>{statusText}</p>
          </>
        )}
        {error ? (
          <div role="alert">
            <InlineNotice tone="danger">{error}</InlineNotice>
          </div>
        ) : null}
      </div>
    </Dialog>
  )
}
