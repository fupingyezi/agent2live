import React from 'react'
import { Link } from 'react-router-dom'
import { InitialsAvatar } from './Controls'
import styles from './management.module.scss'

export interface ResourceRowProps {
  icon?: React.ReactNode
  /** 无 logo 时用于派生字母标识的展示名。 */
  avatarLabel?: string
  logo?: string | undefined
  name: React.ReactNode
  chips?: React.ReactNode
  meta?: React.ReactNode
  actions?: React.ReactNode
  href?: string
  testId?: string
  className?: string
}

/** 管理面资源行：前置图标、字母标识或品牌 logo + 名称/状态签 + 元信息 + 行尾动作。 */
export const ResourceRow: React.FC<ResourceRowProps> = ({
  icon,
  avatarLabel,
  logo,
  name,
  chips,
  meta,
  actions,
  href,
  testId,
  className
}) => {
  const content = (
    <>
      {logo === undefined ? (
        avatarLabel === undefined ? (
          icon === undefined ? null : (
            <span className={styles.rowIcon!}>{icon}</span>
          )
        ) : (
          <InitialsAvatar label={avatarLabel} />
        )
      ) : (
        <span aria-hidden="true" className={styles.initials!}>
          <img className={styles.initialsLogo!} src={logo} alt="" width={20} height={20} />
        </span>
      )}
      <div className={styles.rowMain!}>
        <div className={styles.rowNameLine!}>
          <span className={styles.rowName!}>{name}</span>
          {chips}
        </div>
        {meta === undefined ? null : <div className={styles.rowMeta!}>{meta}</div>}
      </div>
      {actions}
    </>
  )
  const composite = className ? `${styles.row} ${className}` : styles.row
  if (href) {
    return (
      <Link to={href} className={composite} data-testid={testId}>
        {content}
      </Link>
    )
  }
  return (
    <article className={composite} data-testid={testId}>
      {content}
    </article>
  )
}
