import React from 'react'
import { ChevronLeft, EllipsisVertical } from 'lucide-react'
import { Icon, Menu } from '@agent2live/ui-kit'
import { LIVE2D_UI_STAGES, type Live2DUIStage } from '../../../view-state'
import styles from './Live2DProjectTopbar.module.scss'

export type Live2DSaveState = 'saved' | 'dirty' | 'busy' | 'running'

export interface Live2DProjectTopbarProps {
  characterId: string
  characterTitle: string | null
  stage: Live2DUIStage
  saveState: Live2DSaveState
  onBack(): void
  onSelectStage(stage: Live2DUIStage): void
  onOpenHistory(): void
  onSwitchSource(): void
}

const STAGE_NAMES: Record<Live2DUIStage, string> = {
  prepare: '立绘准备',
  layers: '分层',
  psd: '图层工作台',
  rig: '绑定与交付'
}

/** 顶栏只保留身份、页面名与阶段切换；版本与来源操作收进更多菜单。 */
export const Live2DProjectTopbar: React.FC<Live2DProjectTopbarProps> = ({
  characterId,
  characterTitle,
  stage,
  saveState,
  onBack,
  onSelectStage,
  onOpenHistory,
  onSwitchSource
}) => {
  const [overflowOpen, setOverflowOpen] = React.useState(false)
  const busy = saveState === 'busy' || saveState === 'running'
  const closeOverflow = (): void => setOverflowOpen(false)

  return (
    <header
      className={styles.topbar}
      data-testid="live2d-project-topbar"
      data-character-id={characterId}
      data-stage={stage}
      data-save-state={saveState}
    >
      <Icon
        interactive
        label="返回角色驾驶舱"
        size={26}
        glyphSize={15}
        strokeWidth={3.2}
        className={styles.back ?? ''}
        data-testid="live2d-back"
        onClick={onBack}
      >
        <ChevronLeft aria-hidden="true" />
      </Icon>
      {characterTitle ? <span className={styles.character}>{characterTitle}</span> : null}
      <span className={styles.pageName}>Live2D</span>
      <span className={styles.spacer} aria-hidden="true" />
      <nav className={styles.stages} aria-label="制作阶段">
        {LIVE2D_UI_STAGES.map((id) => (
          <button
            key={id}
            type="button"
            className={styles.stageItem}
            data-active={id === stage ? 'true' : 'false'}
            aria-current={id === stage ? 'page' : undefined}
            data-testid={`live2d-stage-${id}`}
            onClick={() => onSelectStage(id)}
          >
            {STAGE_NAMES[id]}
          </button>
        ))}
      </nav>
      <Menu
        label="更多操作"
        placement="bottom-end"
        open={overflowOpen}
        onOpenChange={setOverflowOpen}
        trigger={
          <Icon
            interactive
            label="更多操作"
            className={styles.more ?? ''}
            data-testid="live2d-topbar-overflow"
            disabled={busy}
          >
            <EllipsisVertical size={18} aria-hidden="true" />
          </Icon>
        }
        groups={[
          {
            id: 'project',
            items: [
              {
                id: 'history',
                label: '版本历史',
                description: '查看版本与修改记录',
                disabled: busy,
                onSelect: () => {
                  closeOverflow()
                  onOpenHistory()
                }
              },
              {
                id: 'switch-source',
                label: '切换来源立绘',
                description: '更换当前制作来源',
                disabled: busy,
                onSelect: () => {
                  closeOverflow()
                  onSwitchSource()
                }
              }
            ]
          }
        ]}
      />
    </header>
  )
}
