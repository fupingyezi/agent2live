import React from 'react'
import { cx } from '../../../internal/polymorphic'
import styles from './Table.module.scss'

export interface TableColumn {
  key: string
  label: React.ReactNode
  align?: 'left' | 'right'
}

export interface TableRow {
  id: string
  [key: string]: React.ReactNode
}

export interface TableProps {
  label: string
  columns: TableColumn[]
  rows: TableRow[]
  className?: string
}

export const Table: React.FC<TableProps> = ({ label, columns, rows, className }) => (
  <div className={cx(styles.wrap, className)}>
    <table className={styles.table} aria-label={label}>
      <thead>
        <tr>
          {columns.map((column) => (
            <th key={column.key} scope="col" data-align={column.align ?? 'left'}>
              {column.label}
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.id}>
            {columns.map((column) => (
              <td key={column.key} data-align={column.align ?? 'left'}>
                {row[column.key]}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  </div>
)
