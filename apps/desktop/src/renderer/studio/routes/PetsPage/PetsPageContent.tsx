import React from 'react'
import { Button, EmptyState, InlineNotice } from '@agent2live/ui-kit'
import type { UseQueryResult } from '@tanstack/react-query'
import { PetListItem, type CreatePetMode, type PetDto } from '@studio/pets'
import { StudioError, StudioLoading, StudioPageTopbar } from '@studio/components'
import styles from './PetsPage.module.scss'

export interface PetsPageContentProps {
  query: UseQueryResult<PetDto[]>
  pets: PetDto[]
  error: string | null
  openCreate(mode: CreatePetMode): void
  onEnable(pet: PetDto): void
}

export const PetsPageContent: React.FC<PetsPageContentProps> = ({
  query,
  pets,
  error,
  openCreate,
  onEnable
}) => (
  <div className="studio-page-frame">
    <StudioPageTopbar
      breadcrumb="桌宠"
      actions={
        <>
          <Button variant="secondary" onClick={() => openCreate('import')}>
            导入模型
          </Button>
          <Button onClick={() => openCreate('live2d')}>创建桌宠</Button>
        </>
      }
    />
    <div className={`studio-page ${styles.page}`}>
      <header className={styles.header}>
        <div>
          <h1>桌宠总览</h1>
          <p>同一时间只有一个桌宠在桌面运行。</p>
        </div>
      </header>
      {error === null ? null : <InlineNotice tone="danger">{error}</InlineNotice>}
      {query.isPending ? <StudioLoading label="正在加载桌宠…" /> : null}
      {query.isError ? <StudioError error={query.error} onRetry={() => void query.refetch()} /> : null}
      {query.isSuccess && pets.length === 0 ? (
        <EmptyState
          title="还没有桌宠"
          description="从已交付的 Live2D 模型创建桌宠，或导入一个兼容的外部模型。"
          action={
            <div className={styles.emptyActions}>
              <Button onClick={() => openCreate('live2d')}>从 Live2D 模型创建</Button>
              <Button variant="secondary" onClick={() => openCreate('import')}>
                导入外部模型
              </Button>
            </div>
          }
        />
      ) : null}
      {query.isSuccess && pets.length > 0 ? (
        <ul className={styles.list} aria-label="桌宠列表">
          {pets.map((pet) => (
            <PetListItem key={pet.id} pet={pet} onEnable={onEnable} />
          ))}
        </ul>
      ) : null}
    </div>
  </div>
)
