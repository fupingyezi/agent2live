import React from 'react'
import { Drawer } from '@agent2live/design-system'
import type { Live2DProjectDto, Live2DProjectVersionDto } from '../api/types'
import type { Live2DUIStage } from '../view-state'
import { Live2DProjectTopbar, VersionHistory, type Live2DSaveState } from '../components'
import styles from './Live2DWorkbench.module.scss'

export interface Live2DWorkbenchProps {
  characterId: string
  characterTitle?: string | null
  project: Live2DProjectDto
  version: Live2DProjectVersionDto
  stage: Live2DUIStage
  versions: Live2DProjectVersionDto[]
  saveState: Live2DSaveState
  statusLabel?: string | null
  onBack(): void
  onSelectStage(stage: Live2DUIStage): void
  onOpenVersion(versionId: string): void
  onSwitchSource(): void
  children: React.ReactNode
}

/** 项目壳层只负责项目级身份与版本历史；阶段内容各自渲染唯一的 WorkbenchLayout。 */
export const Live2DWorkbench: React.FC<Live2DWorkbenchProps> = ({
  characterId,
  characterTitle,
  project,
  version,
  stage,
  versions,
  saveState,
  statusLabel = null,
  onBack,
  onSelectStage,
  onOpenVersion,
  onSwitchSource,
  children
}) => {
  const [historyOpen, setHistoryOpen] = React.useState(false)
  const busy = saveState === 'busy'

  return (
    <div
      className={styles['shell']!}
      data-testid="live2d-shell"
      data-character-id={characterId}
      data-project-id={project.id}
      data-version-id={version.id}
      data-stage={stage}
      data-save-state={saveState}
    >
      <Live2DProjectTopbar
        characterId={characterId}
        characterTitle={characterTitle ?? null}
        projectTitle={project.title}
        versionNumber={version.versionNumber}
        sourceArtVersionNumber={version.sourceArtVersionNumber}
        stage={stage}
        saveState={saveState}
        statusLabel={statusLabel}
        onBack={onBack}
        onSelectStage={onSelectStage}
        onOpenHistory={() => setHistoryOpen(true)}
        onSwitchSource={onSwitchSource}
      />
      <div className={styles['region']!}>{children}</div>
      <Drawer
        open={historyOpen}
        onOpenChange={setHistoryOpen}
        title="版本历史"
        side="right"
        modal={false}
        busy={busy}
      >
        <VersionHistory
          versions={versions}
          activeVersionId={project.activeVersionId ?? version.id}
          onSelect={(versionId) => {
            setHistoryOpen(false)
            onOpenVersion(versionId)
          }}
          busy={busy}
        />
      </Drawer>
    </div>
  )
}
