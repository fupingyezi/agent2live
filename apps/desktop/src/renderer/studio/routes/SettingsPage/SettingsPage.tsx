import React from 'react'
import { Link } from 'react-router-dom'
import { Settings } from 'lucide-react'
import type { EmptyProps } from '@agent2live/ui-kit'
import styles from './SettingsPage.module.scss'

export const SettingsPage: React.FC<EmptyProps> = () => (
  <div className={`studio-page ${styles.page!}`} data-testid="settings-page">
    <header className={styles.header!}>
      <span aria-hidden="true">
        <Settings />
      </span>
      <div>
        <h1>设置</h1>
        <p>管理应用信息与本地权限。</p>
      </div>
    </header>
    <nav className={styles.list!} aria-label="设置项">
      <Link to="/settings/about" className={styles.row!}>
        <span className={styles.copy!}>
          <strong>关于</strong>
          <small>版本、运行时与本地数据</small>
        </span>
        <span aria-hidden="true">›</span>
      </Link>
      <Link to="/settings/permissions" className={styles.row!}>
        <span className={styles.copy!}>
          <strong>权限管理</strong>
          <small>文件、命令、网络与桌宠能力</small>
        </span>
        <span aria-hidden="true">›</span>
      </Link>
    </nav>
  </div>
)
