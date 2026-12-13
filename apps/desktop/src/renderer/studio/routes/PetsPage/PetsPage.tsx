import React, { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { Button, EmptyState, type EmptyProps } from '@agent2live/ui-kit'
import { listPets, PetListItem, petKeys, type PetDto } from '@studio/pets'
import { StudioError, StudioLoading, StudioPageTopbar } from '@studio/components'
import styles from './PetsPage.module.scss'

export const PetsPage: React.FC<EmptyProps> = () => {
  const navigate = useNavigate()
  const [pendingEnable, setPendingEnable] = useState<PetDto | null>(null)
  const query = useQuery({
    queryKey: petKeys.list,
    queryFn: ({ signal }) => listPets(signal)
  })
  const pets = [...(query.data ?? [])].sort((left, right) => {
    if (left.enabled !== right.enabled) return left.enabled ? -1 : 1
    const leftStarted = left.lastStartedAt ? Date.parse(left.lastStartedAt) : 0
    const rightStarted = right.lastStartedAt ? Date.parse(right.lastStartedAt) : 0
    if (leftStarted !== rightStarted) return rightStarted - leftStarted
    return Date.parse(left.createdAt) - Date.parse(right.createdAt)
  })

  return (
    <div className="studio-page-frame">
      <StudioPageTopbar
        breadcrumb="桌宠"
        actions={
          <>
            <Button variant="secondary" onClick={() => navigate('/pets?create=import')}>
              导入模型
            </Button>
            <Button onClick={() => navigate('/pets?create=live2d')}>创建桌宠</Button>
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

        {query.isPending ? <StudioLoading label="正在加载桌宠…" /> : null}
        {query.isError ? <StudioError error={query.error} onRetry={() => void query.refetch()} /> : null}
        {query.isSuccess && pets.length === 0 ? (
          <EmptyState
            title="还没有桌宠"
            description="从已交付的 Live2D 模型创建桌宠，或导入一个兼容的外部模型。"
            action={
              <div className={styles.emptyActions}>
                <Button onClick={() => navigate('/pets?create=live2d')}>从 Live2D 模型创建</Button>
                <Button variant="secondary" onClick={() => navigate('/pets?create=import')}>
                  导入外部模型
                </Button>
              </div>
            }
          />
        ) : null}
        {query.isSuccess && pets.length > 0 ? (
          <ul className={styles.list} aria-label="桌宠列表">
            {pets.map((pet) => (
              <PetListItem key={pet.id} pet={pet} onEnable={setPendingEnable} />
            ))}
          </ul>
        ) : null}
        <span className={styles.status} aria-live="polite">
          {pendingEnable ? `准备启用 ${pendingEnable.name}` : ''}
        </span>
      </div>
    </div>
  )
}
