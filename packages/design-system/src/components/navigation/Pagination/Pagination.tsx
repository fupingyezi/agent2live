import React from 'react'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { cx } from '../../../internal/polymorphic'
import styles from './Pagination.module.scss'

export interface PaginationProps {
  page: number
  pageCount: number
  label: string
  onPageChange(page: number): void
  className?: string
}

function pageSlots(page: number, pageCount: number): Array<number | 'ellipsis'> {
  if (pageCount <= 7) return Array.from({ length: pageCount }, (_, index) => index + 1)
  if (page <= 4) return [1, 2, 3, 4, 5, 'ellipsis', pageCount]
  if (page >= pageCount - 3) {
    return [1, 'ellipsis', pageCount - 4, pageCount - 3, pageCount - 2, pageCount - 1, pageCount]
  }
  return [1, 'ellipsis', page - 1, page, page + 1, 'ellipsis', pageCount]
}

export const Pagination: React.FC<PaginationProps> = ({
  page,
  pageCount,
  label,
  onPageChange,
  className
}) => (
  <nav className={cx(styles.pagination, className)} aria-label={label}>
    <button
      type="button"
      aria-label="上一页"
      disabled={page <= 1}
      onClick={() => onPageChange(page - 1)}
    >
      <ChevronLeft size={14} aria-hidden="true" />
    </button>
    {pageSlots(page, pageCount).map((slot, index) =>
      slot === 'ellipsis' ? (
        <span key={`ellipsis-${String(index)}`} className={styles.ellipsis}>
          …
        </span>
      ) : (
        <button
          key={slot}
          type="button"
          aria-label={`第 ${String(slot)} 页`}
          aria-current={slot === page ? 'page' : undefined}
          className={styles.page}
          onClick={() => onPageChange(slot)}
        >
          {slot}
        </button>
      )
    )}
    <button
      type="button"
      aria-label="下一页"
      disabled={page >= pageCount}
      onClick={() => onPageChange(page + 1)}
    >
      <ChevronRight size={14} aria-hidden="true" />
    </button>
  </nav>
)
