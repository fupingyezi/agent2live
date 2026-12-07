import React from 'react'
import { Button } from '@agent2live/ui-kit'
import { ContextBanner } from '../../layout'
import styles from './RigStateBanner.module.scss'

export interface RigStateBannerProps {
  state: { visible: boolean; title: string; description: string; actionLabel: string } | null
  canUpdateBinding: boolean
  busy: boolean
  onUpdateBinding(): void
}

/**
 * 图层绑定提示留在画布内：提示条只保留就地完成或更新绑定，
 * 回图层的入口放在页脚，避免同一动作在两条位置重复出现。
 */
export const RigStateBanner: React.FC<RigStateBannerProps> = ({
  state,
  canUpdateBinding,
  busy,
  onUpdateBinding
}) => {
  if (state === null || !state.visible) return null
  return (
    <div className={styles.banner} data-testid="rig-binding-banner">
      <ContextBanner
        tone="warning"
        title={state.title}
        description={state.description}
        action={
          <Button
            size="sm"
            variant="primary"
            disabled={!canUpdateBinding || busy}
            data-testid="rig-binding-banner-action"
            onClick={onUpdateBinding}
          >
            {state.actionLabel}
          </Button>
        }
      />
    </div>
  )
}
