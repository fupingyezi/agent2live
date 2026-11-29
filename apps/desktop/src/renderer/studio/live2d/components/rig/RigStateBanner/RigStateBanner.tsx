import React from 'react'
import { Link } from 'react-router-dom'
import { Button } from '@agent2live/design-system'
import { ContextBanner } from '../../layout'
import styles from './RigStateBanner.module.scss'

export interface RigStateBannerProps {
  state: { visible: boolean; title: string; description: string } | null
  layersHref: string
  canRebind: boolean
  busy: boolean
  onRebind(): void
}

/**
 * 图层改动后重绑提示留在画布内：标题说明状态，两个动作分别回到图层
 * 或就地重绑；重绑沿用当前参数与动作，只重算网格与物理。
 */
export const RigStateBanner: React.FC<RigStateBannerProps> = ({
  state,
  layersHref,
  canRebind,
  busy,
  onRebind
}) => {
  if (state === null || !state.visible) return null
  return (
    <div className={styles.banner} data-testid="rig-rebind-banner">
      <ContextBanner
        tone="warning"
        title={state.title}
        description={state.description}
        action={
          <>
            <Button asChild size="sm" variant="secondary">
              <Link to={layersHref}>回图层工作台</Link>
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={!canRebind || busy}
              data-testid="rig-rebind-banner-action"
              onClick={onRebind}
            >
              重新绑定
            </Button>
          </>
        }
      />
    </div>
  )
}
