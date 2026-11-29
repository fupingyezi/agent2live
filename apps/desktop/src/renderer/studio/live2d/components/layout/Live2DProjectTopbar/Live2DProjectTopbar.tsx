import React from 'react'
import { ArrowLeft } from 'lucide-react'
import {
  Button,
  IconButton,
  StageRail,
  StatusPill,
  type StageStep,
  type StatusTone
} from '@agent2live/design-system'
import {
  LIVE2D_UI_STAGES,
  LIVE2D_UI_STAGE_LABELS,
  isLive2DUIStage,
  type Live2DUIStage
} from '../../../view-state'
import styles from './Live2DProjectTopbar.module.scss'

export type Live2DSaveState = 'saved' | 'dirty' | 'busy'

export interface Live2DProjectTopbarProps {
  characterId: string
  characterTitle: string | null
  projectTitle: string
  versionNumber: number
  sourceArtVersionNumber: number
  stage: Live2DUIStage
  saveState: Live2DSaveState
  onBack(): void
  onSelectStage(stage: Live2DUIStage): void
  onOpenHistory(): void
  onSwitchSource(): void
}

interface SaveStatePresentation {
  label: string
  tone: StatusTone
}

const SAVE_STATE_PRESENTATION: Record<Live2DSaveState, SaveStatePresentation> = {
  saved: { label: '已保存', tone: 'success' },
  dirty: { label: '有未保存修改', tone: 'warning' },
  busy: { label: '正在处理', tone: 'accent' }
}

/** 导轨表达当前页面在四阶段中的位置；它不是切换控件，阶段推进仍由页面动作驱动。 */
function topbarRailSteps(stage: Live2DUIStage): StageStep[] {
  const currentIndex = LIVE2D_UI_STAGES.indexOf(stage)
  return LIVE2D_UI_STAGES.map((id, index) => ({
    id,
    label: LIVE2D_UI_STAGE_LABELS[id],
    status: index < currentIndex ? 'complete' : index === currentIndex ? 'current' : 'upcoming'
  }))
}

export const Live2DProjectTopbar: React.FC<Live2DProjectTopbarProps> = ({
  characterId,
  characterTitle,
  projectTitle,
  versionNumber,
  sourceArtVersionNumber,
  stage,
  saveState,
  onBack,
  onSelectStage,
  onOpenHistory,
  onSwitchSource
}) => {
  const save = SAVE_STATE_PRESENTATION[saveState]
  const busy = saveState === 'busy'

  return (
    <header
      className={styles['topbar']!}
      data-testid="live2d-project-topbar"
      data-character-id={characterId}
      data-stage={stage}
      data-save-state={saveState}
    >
      <IconButton label="返回角色驾驶舱" data-testid="live2d-back" onClick={onBack}>
        <ArrowLeft size={16} aria-hidden="true" />
      </IconButton>
      <div className={styles['identity']!}>
        <p className={styles['eyebrow']!}>{characterTitle ? `角色 · ${characterTitle}` : 'Live2D 工作台'}</p>
        <p className={styles['title']!} title={projectTitle}>
          {projectTitle}
        </p>
        <p className={styles['meta']!}>
          当前版本 第 {versionNumber} 版 · 来源立绘 第 {sourceArtVersionNumber} 版
        </p>
      </div>
      <StageRail
        className={styles['rail']!}
        steps={topbarRailSteps(stage)}
        label="制作阶段进度"
        stepTestIdPrefix="live2d-stage-"
        onSelectStep={(id) => {
          if (isLive2DUIStage(id)) onSelectStage(id)
        }}
      />
      <div className={styles['saveState']!} role="status" aria-live="polite">
        <StatusPill label={save.label} tone={save.tone} />
      </div>
      <div className={styles['actions']!}>
        <Button
          variant="secondary"
          size="sm"
          aria-haspopup="dialog"
          data-testid="live2d-switch-source"
          disabled={busy}
          onClick={onSwitchSource}
        >
          切换来源立绘
        </Button>
        <Button
          variant="secondary"
          size="sm"
          aria-haspopup="dialog"
          data-testid="live2d-toggle-history"
          disabled={busy}
          onClick={onOpenHistory}
        >
          版本历史
        </Button>
      </div>
    </header>
  )
}
