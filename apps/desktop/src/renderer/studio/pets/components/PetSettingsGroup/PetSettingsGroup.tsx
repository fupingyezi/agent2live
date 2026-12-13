import React from 'react'
import { Card } from '@agent2live/ui-kit'
import styles from './PetSettingsGroup.module.scss'

export interface PetSettingsGroupProps {
  title: string
  description?: string
  children: React.ReactNode
}

export const PetSettingsGroup: React.FC<PetSettingsGroupProps> = ({ title, description, children }) => (
  <Card
    title={title}
    {...(description === undefined ? {} : { description })}
    className={styles.group!}
    bodyClassName={styles.flushBody!}
  >
    <div className={styles.rows}>{children}</div>
  </Card>
)
