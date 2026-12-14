import React from 'react'
import { Button } from '@agent2live/ui-kit'
import { AlertTriangle, RefreshCw, Settings2 } from 'lucide-react'
import styles from '../Pet/pet.module.scss'

export interface ModelErrorCardProps {
  hasPreviousFrame: boolean
  onRetry(): void
  onOpenSettings(): void
}

export const ModelErrorCard: React.FC<ModelErrorCardProps> = ({
  hasPreviousFrame,
  onRetry,
  onOpenSettings
}) => (
  <section className={styles.errorCard!} role="alert" aria-live="assertive" data-interactive="true">
    <div className={styles.errorHeading!}>
      <AlertTriangle size={16} aria-hidden="true" />
      <strong>角色加载失败</strong>
    </div>
    <p>{hasPreviousFrame ? '上一版本已保留，可重试或换回已交付的模型。' : '当前角色模型暂时无法显示。'}</p>
    <div className={styles.errorActions!}>
      <Button size="sm" variant="primary" leadingIcon={<RefreshCw size={14} />} onClick={onRetry}>
        重试
      </Button>
      <Button size="sm" variant="secondary" leadingIcon={<Settings2 size={14} />} onClick={onOpenSettings}>
        打开 Studio
      </Button>
    </div>
  </section>
)
