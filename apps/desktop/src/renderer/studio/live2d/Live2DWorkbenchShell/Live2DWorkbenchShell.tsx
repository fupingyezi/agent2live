import React from 'react'
import { Button, PageHeader, StageRail, WorkbenchLayout } from '@agent2live/design-system'
import type { Live2DProjectDto, Live2DProjectVersionDto } from '../api/types'
import { LIVE2D_UI_STAGES, LIVE2D_UI_STAGE_LABELS, stageRailSteps, type Live2DUIStage } from '../view-state'
import { VersionHistory } from '../VersionHistory/VersionHistory'
import styles from './Live2DWorkbenchShell.module.scss'

export interface Live2DWorkbenchShellProps {
  characterId: string
  characterTitle?: string | null
  project: Live2DProjectDto
  version: Live2DProjectVersionDto
  stage: Live2DUIStage
  versions: Live2DProjectVersionDto[]
  onSelectStage(stage: Live2DUIStage): void
  onOpenVersion(versionId: string): void
  onSwitchSource(): void
  busy?: boolean
  children: React.ReactNode
}

const HISTORY_PANEL_ID = 'live2d-version-history'

export const Live2DWorkbenchShell: React.FC<Live2DWorkbenchShellProps> = ({
  characterId,
  characterTitle,
  project,
  version,
  stage,
  versions,
  onSelectStage,
  onOpenVersion,
  onSwitchSource,
  busy = false,
  children
}) => {
  const [historyOpen, setHistoryOpen] = React.useState(false)

  return (
    <div
      className={styles['shell']!}
      data-testid="live2d-shell"
      data-character-id={characterId}
      data-project-id={project.id}
      data-version-id={version.id}
      data-stage={stage}
    >
      <WorkbenchLayout
        topbar={
          <div className={styles['topbar']!}>
            <PageHeader
              compact
              eyebrow={characterTitle ? `角色 · ${characterTitle}` : 'Live2D 工作台'}
              title={project.title}
              description={`当前版本 第 ${version.versionNumber} 版 · 来源立绘 第 ${version.sourceArtVersionNumber} 版`}
              actions={
                <>
                  <Button
                    variant="secondary"
                    data-testid="live2d-switch-source"
                    disabled={busy}
                    onClick={onSwitchSource}
                  >
                    切换来源立绘
                  </Button>
                  <Button
                    variant="secondary"
                    aria-expanded={historyOpen}
                    aria-controls={historyOpen ? HISTORY_PANEL_ID : undefined}
                    data-testid="live2d-toggle-history"
                    onClick={() => setHistoryOpen((open) => !open)}
                  >
                    版本历史
                  </Button>
                </>
              }
            />
            <div className={styles['rail']!}>
              <StageRail steps={stageRailSteps(version.stage)} label="制作阶段进度" />
            </div>
          </div>
        }
        context={
          historyOpen ? (
            <div id={HISTORY_PANEL_ID} className={styles['history']!}>
              <VersionHistory
                versions={versions}
                activeVersionId={project.activeVersionId ?? version.id}
                onSelect={onOpenVersion}
                busy={busy}
              />
            </div>
          ) : null
        }
        actionBar={
          <div className={styles['actionbar']!}>
            <span className={styles['actionbar-status']!}>正在查看：{LIVE2D_UI_STAGE_LABELS[stage]}</span>
            <nav className={styles['stage-switch']!} aria-label="切换制作页面">
              {LIVE2D_UI_STAGES.map((candidate) => (
                <Button
                  key={candidate}
                  size="sm"
                  variant={candidate === stage ? 'secondary' : 'quiet'}
                  aria-current={candidate === stage ? 'page' : undefined}
                  data-testid={`live2d-stage-${candidate}`}
                  onClick={() => onSelectStage(candidate)}
                >
                  {LIVE2D_UI_STAGE_LABELS[candidate]}
                </Button>
              ))}
            </nav>
          </div>
        }
      >
        {children}
      </WorkbenchLayout>
    </div>
  )
}
