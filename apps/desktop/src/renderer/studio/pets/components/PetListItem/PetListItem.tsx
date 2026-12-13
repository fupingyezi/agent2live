import React from 'react'
import { Link } from 'react-router-dom'
import { ChevronRight } from 'lucide-react'
import { Avatar, Button, StatusPill } from '@agent2live/ui-kit'
import { formatDateTime } from '@studio/format'
import { useAssetUrl } from '@studio/hooks'
import type { PetDto } from '../../api'
import styles from './PetListItem.module.scss'

export interface PetListItemProps {
  pet: PetDto
  onEnable(pet: PetDto): void
}

export const PetListItem: React.FC<PetListItemProps> = ({ pet, onEnable }) => {
  const { url } = useAssetUrl(pet.avatarAssetId)
  return (
    <li className={styles.item} data-state={pet.enabled ? 'enabled' : 'disabled'}>
      <Link className={styles.main} to={`/pets/${pet.id}`} aria-label={`打开 ${pet.name} 设置`}>
        <Avatar
          className={styles.avatar!}
          {...(url === null ? {} : { src: url })}
          name={pet.name}
          size={48}
        />
        <span className={styles.identity}>
          <strong>{pet.name}</strong>
          <StatusPill label={pet.enabled ? '已启用' : '未启用'} tone={pet.enabled ? 'success' : 'neutral'} />
        </span>
        <span className={styles.started} data-visual-volatile="last-started">
          {pet.lastStartedAt ? `上次启动 ${formatDateTime(pet.lastStartedAt)}` : '尚未启动'}
        </span>
        <ChevronRight className={styles.chevron} size={16} aria-hidden="true" />
      </Link>
      {!pet.enabled ? (
        <Button
          className={styles.enable!}
          variant="secondary"
          size="sm"
          aria-label={`启用 ${pet.name}`}
          onClick={() => onEnable(pet)}
        >
          启用
        </Button>
      ) : null}
    </li>
  )
}
