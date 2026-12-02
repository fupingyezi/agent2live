import React from 'react'
import { ChevronRight } from 'lucide-react'
import { cx } from '../../../internal/polymorphic'
import styles from './Breadcrumb.module.scss'

export interface BreadcrumbItem {
  id: string
  label: React.ReactNode
  href?: string
}

export interface BreadcrumbProps {
  label: string
  items: BreadcrumbItem[]
  className?: string
}

export const Breadcrumb: React.FC<BreadcrumbProps> = ({ label, items, className }) => {
  const visible =
    items.length > 3 ? [items[0]!, { id: 'ellipsis', label: '…' }, items.at(-1)!] : items

  return (
    <nav className={cx(styles.breadcrumb, className)} aria-label={label}>
      <ol>
        {visible.map((item, index) => {
          const current = index === visible.length - 1
          return (
            <li key={item.id}>
              {item.id === 'ellipsis' ? (
                <span className={styles.ellipsis}>{item.label}</span>
              ) : item.href && !current ? (
                <a href={item.href}>{item.label}</a>
              ) : (
                <span aria-current={current ? 'page' : undefined}>{item.label}</span>
              )}
              {index < visible.length - 1 ? (
                <ChevronRight className={styles.separator} size={12} aria-hidden="true" />
              ) : null}
            </li>
          )
        })}
      </ol>
    </nav>
  )
}
