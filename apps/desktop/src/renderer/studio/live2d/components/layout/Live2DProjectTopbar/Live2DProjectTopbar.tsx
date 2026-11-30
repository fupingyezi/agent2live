import React from 'react'
import { ChevronDown, ChevronLeft, Ellipsis } from 'lucide-react'
import {
  Button,
  IconButton,
  Popover,
  StageRail,
  type StageStep,
  type StatusTone
} from '@agent2live/design-system'
import { LIVE2D_UI_STAGES, isLive2DUIStage, type Live2DUIStage } from '../../../view-state'
import styles from './Live2DProjectTopbar.module.scss'

export type Live2DSaveState = 'saved' | 'dirty' | 'busy' | 'running'

export interface Live2DProjectTopbarProps {
  characterId: string
  characterTitle: string | null
  projectTitle: string
  versionNumber: number
  sourceArtVersionNumber: number
  stage: Live2DUIStage
  saveState: Live2DSaveState
  /** 阶段页提供的状态文案优先于通用保存态，用来表达写提示词、提案和生图等瞬时状态。 */
  statusLabel?: string | null
  onBack(): void
  onSelectStage(stage: Live2DUIStage): void
  onOpenHistory(): void
  onSwitchSource(): void
}

interface SaveStatePresentation {
  label: string
  tone: StatusTone
}

const STAGE_NAMES: Record<Live2DUIStage, string> = {
  prepare: '立绘准备',
  layers: '分层',
  psd: '图层工作台',
  rig: '绑定与交付'
}

const STAGE_DOCUMENTS: Record<Live2DUIStage, string> = {
  prepare: '准备文档',
  layers: '图层文档',
  psd: '图层文档',
  rig: '绑定文档'
}

/** 导轨表达当前页面在四阶段中的位置；阶段名使用交付语义，不复用短导航文案。 */
function topbarRailSteps(stage: Live2DUIStage): StageStep[] {
  const currentIndex = LIVE2D_UI_STAGES.indexOf(stage)
  return LIVE2D_UI_STAGES.map((id, index) => ({
    id,
    label: STAGE_NAMES[id],
    status: index < currentIndex ? 'complete' : index === currentIndex ? 'current' : 'upcoming'
  }))
}

function saveStatePresentation(stage: Live2DUIStage, saveState: Live2DSaveState): SaveStatePresentation {
  if (saveState === 'busy') return { label: '正在处理', tone: 'accent' }
  if (saveState === 'running') return { label: '正在生成角色板', tone: 'accent' }
  if (saveState === 'dirty') {
    return {
      label: stage === 'rig' ? '绑定需要重做' : `${STAGE_DOCUMENTS[stage]}有未保存修改`,
      tone: 'warning'
    }
  }
  return { label: `${STAGE_DOCUMENTS[stage]}已保存`, tone: 'success' }
}

export const Live2DProjectTopbar: React.FC<Live2DProjectTopbarProps> = ({
  characterId,
  characterTitle,
  projectTitle,
  versionNumber,
  sourceArtVersionNumber,
  stage,
  saveState,
  statusLabel = null,
  onBack,
  onSelectStage,
  onOpenHistory,
  onSwitchSource
}) => {
  const [overflowOpen, setOverflowOpen] = React.useState(false)
  const save = saveStatePresentation(stage, saveState)
  const busy = saveState === 'busy' || saveState === 'running'
  const stageNumber = LIVE2D_UI_STAGES.indexOf(stage) + 1
  const closeOverflow = (): void => setOverflowOpen(false)

  return (
    <header
      className={styles['topbar']!}
      data-testid="live2d-project-topbar"
      data-character-id={characterId}
      data-stage={stage}
      data-save-state={saveState}
    >
      <div className={styles['identity']!}>
        <IconButton
          label="返回角色驾驶舱"
          variant="quiet"
          className={styles['back']!}
          data-testid="live2d-back"
          onClick={onBack}
        >
          <ChevronLeft size={16} aria-hidden="true" />
        </IconButton>
        {characterTitle ? <span className={styles['character']!}>{characterTitle}</span> : null}
        <span className={styles['project']!} title={projectTitle}>
          {projectTitle}
        </span>
        <span className={styles['source']!}>来源立绘 第 {sourceArtVersionNumber} 版</span>
      </div>
      <div className={styles['trailing']!}>
        <span className={styles['version']!}>
          Live2D 第 {versionNumber} 版
          <ChevronDown size={14} aria-hidden="true" />
        </span>
        <div className={styles['stage']!}>
          <StageRail
            compact
            steps={topbarRailSteps(stage)}
            label="制作阶段进度"
            stepTestIdPrefix="live2d-stage-"
            onSelectStep={(id) => {
              if (isLive2DUIStage(id)) onSelectStage(id)
            }}
          />
          <span className={styles['stageCaption']!}>
            {stageNumber} / 4　{STAGE_NAMES[stage]}
          </span>
          <ChevronDown className={styles['stageChevron']!} size={14} aria-hidden="true" />
        </div>
        <div className={styles['saveState']!} role="status" aria-live="polite" data-tone={save.tone}>
          <span className={styles['statusText']!}>{statusLabel ?? save.label}</span>
        </div>
        <Popover
          label="更多操作"
          placement="bottom-end"
          open={overflowOpen}
          onOpenChange={setOverflowOpen}
          trigger={
            <IconButton
              label="更多操作"
              variant="quiet"
              className={styles['more']!}
              data-testid="live2d-topbar-overflow"
              disabled={busy}
            >
              <Ellipsis size={16} aria-hidden="true" />
            </IconButton>
          }
        >
          <div className={styles['menu']!}>
            <Button
              variant="ghost"
              size="sm"
              className={styles['menuItem']!}
              data-testid="live2d-toggle-history"
              disabled={busy}
              onClick={() => {
                closeOverflow()
                onOpenHistory()
              }}
            >
              版本历史
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className={styles['menuItem']!}
              data-testid="live2d-switch-source"
              disabled={busy}
              onClick={() => {
                closeOverflow()
                onSwitchSource()
              }}
            >
              切换来源立绘
            </Button>
          </div>
        </Popover>
      </div>
    </header>
  )
}
