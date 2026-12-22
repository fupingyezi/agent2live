import React, { useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { ChevronLeft } from 'lucide-react'
import { Button, Field, Icon, InlineNotice, Select, TextField, type EmptyProps } from '@agent2live/ui-kit'
import {
  PET_MEMORY_KINDS,
  PET_MEMORY_SOURCE_KINDS as PET_MEMORY_SOURCES,
  PET_MEMORY_STATUSES
} from '@agent2live/contracts'
import { StudioError, StudioLoading, StudioPageTopbar } from '@studio/components'
import { usePetMemory, type PetMemoryDto, type PetMemoryFilterState } from '@studio/pets'
import styles from './PetMemoryPage.module.scss'

const KIND_LABEL: Record<(typeof PET_MEMORY_KINDS)[number], string> = {
  fact: '事实',
  preference: '偏好',
  event: '事件',
  summary: '摘要'
}

const STATUS_LABEL: Record<(typeof PET_MEMORY_STATUSES)[number], string> = {
  pending: '待审核',
  active: '生效',
  superseded: '已替代',
  deleted: '已删除'
}

const SOURCE_LABEL: Record<(typeof PET_MEMORY_SOURCES)[number], string> = {
  chat: '对话',
  user: '用户',
  task: '任务'
}

interface MemoryReviewProps {
  memory: PetMemoryDto
  state: ReturnType<typeof usePetMemory>
}

const MemoryReview: React.FC<MemoryReviewProps> = ({ memory, state }) => {
  const { busy, remove, patch } = state
  const correction = !!memory.supersedesId
  function patchMemory(row: PetMemoryDto, input: Parameters<typeof patch.mutate>[0]['input']) {
    patch.mutate({ memoryId: row.id, rowVersion: row.rowVersion, input })
  }
  if (memory.status === 'deleted') return null
  return (
    <>
      {' '}
      {memory.status !== 'pending' ? null : (
        <Button
          size="sm"
          variant="quiet"
          disabled={busy || (correction && !memory.previousContent)}
          onClick={() => patchMemory(memory, { status: 'active' })}
        >
          {correction ? '确认替换' : '生效'}
        </Button>
      )}
      {memory.status !== 'active' ? null : (
        <Button
          size="sm"
          variant="quiet"
          disabled={busy}
          onClick={() => patchMemory(memory, { status: 'superseded' })}
        >
          替代
        </Button>
      )}
      <Button
        size="sm"
        variant="quiet"
        disabled={busy}
        onClick={() => remove.mutate({ memoryId: memory.id, rowVersion: memory.rowVersion })}
      >
        {memory.status === 'pending' ? '拒绝' : '删除'}
      </Button>
    </>
  )
}

interface PetMemoryViewProps {
  id: string
  state: ReturnType<typeof usePetMemory>
}

interface MemoryDetailProps {
  memory: PetMemoryDto
  correction: boolean
}

const MemoryDetail: React.FC<MemoryDetailProps> = ({ memory, correction }) => (
  <>
    {' '}
    <div className={styles.tags}>
      <span>{KIND_LABEL[memory.kind]}</span>
      <span>{STATUS_LABEL[memory.status]}</span>
      <span>{SOURCE_LABEL[memory.sourceKind]}</span>
      <span>{memory.importance}</span>
      {memory.sourceRef && <span>来源 {memory.sourceRef}</span>}
    </div>
    {correction && (
      <p className={styles.content}>
        {memory.previousContent ? '原记忆　' + memory.previousContent : '原记忆已变更或失效，请拒绝此建议。'}
      </p>
    )}
  </>
)

const PetMemoryView: React.FC<PetMemoryViewProps> = ({ id, state }) => {
  const navigate = useNavigate()
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draft, setDraft] = useState('')
  const { pet, filter, setFilter, items, nextCursor, patch, busy } = state
  if (pet === undefined) return null

  const patchMemory = (memory: PetMemoryDto, input: Parameters<typeof patch.mutate>[0]['input']) => {
    patch.mutate({ memoryId: memory.id, input, rowVersion: memory.rowVersion })
  }

  return (
    <div className="studio-page-frame">
      <StudioPageTopbar
        title={`记忆 / ${pet.name}`}
        leading={
          <Icon
            interactive
            label="返回桌宠设置"
            size={26}
            glyphSize={15}
            strokeWidth={3.2}
            className={styles.back ?? ''}
            data-testid="pet-memory-back"
            onClick={() => navigate(`/pets/${id}`)}
          >
            <ChevronLeft aria-hidden="true" />
          </Icon>
        }
      />
      {state.error === null ? null : <InlineNotice tone="danger">{state.error}</InlineNotice>}
      <div className={styles.filters}>
        <Field label="类型">
          <Select
            aria-label="记忆类型"
            value={filter.kind ?? 'all'}
            onValueChange={(value) =>
              setFilter({
                kind: value === 'all' ? undefined : (value as PetMemoryFilterState['kind']),
                cursor: undefined
              })
            }
          >
            <option value="all">全部</option>
            {PET_MEMORY_KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {KIND_LABEL[kind]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="状态">
          <Select
            aria-label="记忆状态"
            value={filter.status ?? 'all'}
            onValueChange={(value) =>
              setFilter({
                status: value === 'all' ? undefined : (value as PetMemoryFilterState['status']),
                cursor: undefined
              })
            }
          >
            <option value="all">全部</option>
            {PET_MEMORY_STATUSES.map((status) => (
              <option key={status} value={status}>
                {STATUS_LABEL[status]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="来源">
          <Select
            aria-label="记忆来源"
            value={filter.sourceKind ?? 'all'}
            onValueChange={(value) =>
              setFilter({
                sourceKind: value === 'all' ? undefined : (value as PetMemoryFilterState['sourceKind']),
                cursor: undefined
              })
            }
          >
            <option value="all">全部</option>
            {PET_MEMORY_SOURCES.map((source) => (
              <option key={source} value={source}>
                {SOURCE_LABEL[source]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="搜索">
          <TextField
            aria-label="搜索记忆"
            value={filter.search ?? ''}
            onValueChange={(value) => setFilter({ search: value, cursor: undefined })}
          />
        </Field>
      </div>

      {items.length === 0 ? <div className={styles.empty}>暂无记忆</div> : null}
      <div className={styles.list}>
        {items.map((memory) => {
          const editing = editingId === memory.id
          const correction = memory.status === 'pending' && memory.supersedesId !== null
          return (
            <article className={styles.row} key={memory.id} data-testid="pet-memory-row">
              <div className={styles.summary}>
                <MemoryDetail memory={memory} correction={correction} />
                {editing ? (
                  <TextField aria-label="编辑记忆" value={draft} onValueChange={setDraft} maxLength={4000} />
                ) : (
                  <p className={styles.content}>
                    {correction && '新记忆　'}
                    {memory.content}
                  </p>
                )}
              </div>
              <div className={styles.actions}>
                {editing ? (
                  <>
                    <Button
                      size="sm"
                      disabled={busy || draft.trim().length === 0}
                      onClick={() => {
                        patchMemory(memory, { content: draft.trim() })
                        setEditingId(null)
                      }}
                    >
                      保存
                    </Button>
                    <Button size="sm" variant="quiet" onClick={() => setEditingId(null)}>
                      取消
                    </Button>
                  </>
                ) : (
                  <>
                    <Button
                      size="sm"
                      variant="quiet"
                      disabled={busy}
                      onClick={() => patchMemory(memory, { importance: memory.importance === 5 ? 3 : 5 })}
                    >
                      {memory.importance === 5 ? '取消固定' : '固定'}
                    </Button>
                    <Button
                      size="sm"
                      variant="quiet"
                      disabled={busy}
                      onClick={() => {
                        setEditingId(memory.id)
                        setDraft(memory.content)
                      }}
                    >
                      编辑
                    </Button>
                    <MemoryReview memory={memory} state={state} />
                  </>
                )}
              </div>
            </article>
          )
        })}
      </div>
      {nextCursor === null ? null : (
        <Button size="sm" variant="secondary" onClick={() => setFilter({ cursor: nextCursor })}>
          下一页
        </Button>
      )}
    </div>
  )
}

export const PetMemoryPage: React.FC<EmptyProps> = () => {
  const { id = '' } = useParams()
  const state = usePetMemory(id)
  if (state.petQuery.isPending) return <StudioLoading label="正在加载记忆" />
  if (state.petQuery.isError) {
    return <StudioError error={state.petQuery.error} onRetry={() => void state.petQuery.refetch()} />
  }
  return <PetMemoryView id={id} state={state} />
}
