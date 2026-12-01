import React from 'react'
import { Button } from '@agent2live/design-system'
import { ContextBanner } from '../../layout'
import styles from './RigStateBanner.module.scss'

export interface RigStateBannerProps {
  state: { visible: boolean; title: string; description: string } | null
  canRebind: boolean
  busy: boolean
  onRebind(): void
}

/**
 * 图层改动后重绑提示留在画布内：提示条只保留就地重绑，
 * 回图层的入口放在页脚，避免同一动作在两条位置重复出现。
 */
export const RigStateBanner: React.FC<RigStateBannerProps> = ({ state, canRebind, busy, onRebind }) => {
  if (state === null || !state.visible) return null
  return (
    <div className={styles.banner} data-testid="rig-rebind-banner">
      <ContextBanner
        tone="warning"
        title={state.title}
        description={state.description}
        action={
          <Button
            size="sm"
            variant="primary"
            disabled={!canRebind || busy}
            data-testid="rig-rebind-banner-action"
            onClick={onRebind}
          >
            重新绑定
          </Button>
        }
      />
    </div>
  )
}
