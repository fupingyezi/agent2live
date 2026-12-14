import React from 'react'
import styles from './ThinkingIcon.module.scss'

export interface ThinkingIconProps {
  label?: string
}

export const ThinkingIcon: React.FC<ThinkingIconProps> = ({ label = '思考中' }) => (
  <span className={styles.thinking} role="status" aria-label={label}>
    <span className={styles.dot} />
    <span className={styles.dot} />
    <span className={styles.dot} />
  </span>
)
