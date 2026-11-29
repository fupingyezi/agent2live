import React from 'react'
import { SelectionTools, type SelectionToolsComponentProps } from '../SelectionTools/SelectionTools'
import styles from './PsdViewToolbar.module.scss'

export interface PsdViewToolbarProps extends SelectionToolsComponentProps {
  /** 选区摘要；状态徽标由工具栏根据 hasSelection 生成，保证窄宽度下仍然可读。 */
  status?: React.ReactNode
  /** 页面把选区状态放在画布下方时关闭工具条内的重复状态。 */
  showStatus?: boolean
}

/**
 * PSD 工具条把选区控件和状态摘要分开：控件在 1080px 以下允许换行，
 * 状态摘要独占一行，不会被按钮挤掉。
 */
export const PsdViewToolbar: React.FC<PsdViewToolbarProps> = ({
  status = null,
  showStatus = true,
  layout = 'toolbar',
  ...selection
}) => {
  return (
    <div className={styles.root} data-testid="psd-view-toolbar">
      <div className={styles.row}>
        <div className={styles.controls}>
          <SelectionTools {...selection} layout={layout} />
        </div>
        {showStatus ? (
          <div className={styles.status} role="status" data-testid="psd-toolbar-status">
            <span
              className={styles.badge}
              data-testid="psd-selection-state"
              data-active={selection.hasSelection ? 'true' : 'false'}
            >
              {selection.hasSelection ? '已建立选区' : '未建立选区'}
            </span>
            {status !== null ? <span className={styles.summary}>{status}</span> : null}
          </div>
        ) : null}
      </div>
    </div>
  )
}
