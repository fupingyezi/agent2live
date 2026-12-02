import React from 'react'
import { ArrowUpRight } from 'lucide-react'
import { cx } from '../../../internal/polymorphic'
import styles from './Link.module.scss'

export type LinkVariant = 'inline' | 'standalone' | 'resource'

export interface LinkProps extends React.AnchorHTMLAttributes<HTMLAnchorElement> {
  variant?: LinkVariant
  external?: boolean
  icon?: React.ReactNode
}

export const Link: React.FC<LinkProps> = ({
  variant = 'inline',
  external = false,
  icon,
  className,
  children,
  target,
  rel,
  ...rest
}) => (
  <a
    className={cx(styles.link, styles[variant], className)}
    target={external ? '_blank' : target}
    rel={external ? 'noopener noreferrer' : rel}
    {...rest}
  >
    {icon ? (
      <span className={styles.leadingIcon} aria-hidden="true">
        {icon}
      </span>
    ) : null}
    <span>{children}</span>
    {external ? <ArrowUpRight className={styles.externalIcon} size={14} aria-hidden="true" /> : null}
  </a>
)
