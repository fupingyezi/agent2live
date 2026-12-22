import React, { useEffect, useState } from 'react'
import { useMutation, useQuery } from '@tanstack/react-query'
import type { UserTaskDto, UserTaskNotice, UserTaskScope } from '@agent2live/contracts'
import { Button, Checkbox, Input, Modal, Select, useNotification } from '@agent2live/ui-kit'
import { ApiClient, ApiError, newIdempotencyKey, type ApiRequestOptions } from './http/client'
import styles from './UserTasks.module.scss'

const client = new ApiClient({ getLocalServiceInfo: () => window.agent2live.getLocalServiceInfo() })

const repeatLabel = { once: '一次', daily: '每天', weekly: '每周' }

interface ReminderDeliveryProps {
  petId?: string
}

export const ReminderDelivery: React.FC<ReminderDeliveryProps> = ({ petId }) => {
  const { notify } = useNotification()
  useEffect(() => {
    let pending = false
    async function claim() {
      if (document.hidden || pending) return
      pending = true
      try {
        const { items } = await client.request<{ items: UserTaskNotice[] }>('/api/v1/user-reminders/claim', {
          method: 'POST',
          body: petId === undefined ? {} : { petId }
        })
        for (const notice of items) notify({ title: '待办提醒', message: notice.title, durationMs: 9000 })
      } catch {
        // 本地服务重启后继续领取尚未送达的提醒。
      } finally {
        pending = false
      }
    }
    const timer = setInterval(() => void claim(), 10_000)
    document.addEventListener('visibilitychange', claim)
    void claim()
    return () => {
      clearInterval(timer)
      document.removeEventListener('visibilitychange', claim)
    }
  }, [petId, notify])
  return null
}

function useTasks(scope: UserTaskScope) {
  const path = '/api/v1/user-tasks/' + scope.kind + '/' + encodeURIComponent(scope.id)
  const query = useQuery({
    queryKey: ['userTasks', scope.kind, scope.id],
    queryFn: ({ signal }) => client.request<{ items: UserTaskDto[] }>(path, { signal }),
    refetchInterval: 15_000,
    retry: false
  })
  const mutation = useMutation({
    mutationFn: ({ suffix, options }: { suffix: string; options: ApiRequestOptions }) =>
      client.request<UserTaskDto>(path + suffix, { ...options, idempotencyKey: newIdempotencyKey() }),
    onSettled: () => query.refetch()
  })
  return { query, mutation }
}

interface TaskItemProps {
  task: UserTaskDto
  mutation: ReturnType<typeof useTasks>['mutation']
}

function localInput(at: number, timezone: string): string {
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23'
  }).formatToParts(at)
  const fields = Object.fromEntries(parts.map(({ type, value }) => [type, value]))
  return `${fields.year}-${fields.month}-${fields.day}T${fields.hour}:${fields.minute}`
}

interface ReminderFormProps extends TaskItemProps {
  timezone: string
  when: string
  onClose(): void
}

const ReminderForm: React.FC<ReminderFormProps> = ({ task, mutation, timezone, when, onClose }) => {
  const disabled = mutation.isPending
  const suffix = '/' + encodeURIComponent(task.id)
  const [localTime, setLocalTime] = useState(when)
  const [repeat, setRepeat] = useState<string>(task.reminder?.repeat ?? 'once')
  const save = () =>
    mutation.mutate(
      {
        suffix: suffix + '/reminder',
        options: { method: 'PUT', ifMatch: task.version, body: { localTime, timezone, repeat } }
      },
      { onSuccess: onClose }
    )
  return (
    <>
      <Input aria-label="提醒时间" type="datetime-local" value={localTime} onValueChange={setLocalTime} />
      <div className={styles.row!}>
        <Select size="sm" aria-label="重复规则" value={repeat} onValueChange={setRepeat}>
          {Object.entries(repeatLabel).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </Select>
        <Button size="sm" disabled={disabled || !localTime} onClick={save}>
          保存提醒
        </Button>
        <Button size="sm" variant="quiet" onClick={onClose}>
          返回
        </Button>
      </div>
      <span className={styles.hint!}>{timezone} · 应用退出后，重开时合并补发。</span>
    </>
  )
}

const TaskReminder: React.FC<TaskItemProps> = ({ task, mutation }) => {
  const { reminder } = task
  const timezone = reminder?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
  const when = reminder?.nextAt ? localInput(reminder.nextAt, timezone) : ''
  const [editing, setEditing] = useState(false)
  const [confirmCancel, setConfirmCancel] = useState(false)
  const disabled = mutation.isPending
  const suffix = '/' + encodeURIComponent(task.id)
  const cancel = (target: string) =>
    mutation.mutate(
      { suffix: suffix + target, options: { method: 'DELETE', ifMatch: task.version } },
      { onSuccess: () => setEditing(false) }
    )
  return (
    <>
      {reminder ? (
        <span className={styles.hint!}>
          {when ? when.replace('T', ' ') : '等待提醒'} · {timezone} · {repeatLabel[reminder.repeat]}
        </span>
      ) : null}
      {editing && task.status === 'open' ? (
        <ReminderForm
          key={task.version}
          task={task}
          mutation={mutation}
          timezone={timezone}
          when={when}
          onClose={() => setEditing(false)}
        />
      ) : (
        <div className={styles.row!}>
          {task.status === 'open' ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={disabled}
              onClick={() => {
                setEditing(true)
              }}
            >
              {reminder ? '改期' : '设置提醒'}
            </Button>
          ) : null}
          {reminder ? (
            <Button size="sm" variant="quiet" disabled={disabled} onClick={() => cancel('/reminder')}>
              取消提醒
            </Button>
          ) : null}
          {confirmCancel ? (
            <>
              <Button size="sm" disabled={disabled} onClick={() => cancel('')}>
                确认取消
              </Button>
              <Button size="sm" variant="quiet" onClick={() => setConfirmCancel(false)}>
                返回
              </Button>
            </>
          ) : (
            <Button size="sm" variant="quiet" disabled={disabled} onClick={() => setConfirmCancel(true)}>
              取消待办
            </Button>
          )}
        </div>
      )}
    </>
  )
}

const TaskItem: React.FC<TaskItemProps> = ({ task, mutation }) => {
  const disabled = mutation.isPending
  const suffix = '/' + encodeURIComponent(task.id)
  const update = (body: unknown) =>
    mutation.mutate({ suffix, options: { method: 'PATCH', ifMatch: task.version, body } })
  return (
    <li className={styles.item!}>
      <div className={styles.row!}>
        <Checkbox
          checked={task.status === 'done'}
          disabled={disabled}
          onCheckedChange={(done) => update({ status: done ? 'done' : 'open' })}
        >
          {task.title}
        </Checkbox>
        <span className={styles.progress!}>{task.progress}</span>
      </div>
      {task.steps.length > 0 ? (
        <div className={styles.steps!}>
          {task.steps.map((step, index) => (
            <Checkbox
              key={index}
              checked={step.done}
              disabled={disabled}
              onCheckedChange={(done) =>
                update({ steps: task.steps.map((s, i) => (i === index ? { ...s, done } : s)) })
              }
            >
              {step.title}
            </Checkbox>
          ))}
        </div>
      ) : null}
      <TaskReminder task={task} mutation={mutation} />
    </li>
  )
}

interface TaskListProps {
  tasks: ReturnType<typeof useTasks>
}

const TaskList: React.FC<TaskListProps> = ({ tasks: { query, mutation } }) => {
  const [title, setTitle] = useState('')
  const reason =
    mutation.error instanceof ApiError ? mutation.error.problem.error.details?.['reason'] : undefined
  return (
    <div className={styles.list!}>
      <form
        className={styles.row!}
        onSubmit={(event) => {
          event.preventDefault()
          if (title.trim())
            mutation.mutate(
              { suffix: '', options: { method: 'POST', body: { title: title.trim() } } },
              { onSuccess: () => setTitle('') }
            )
        }}
      >
        <Input
          aria-label="待办标题"
          placeholder="新待办"
          maxLength={160}
          value={title}
          onValueChange={setTitle}
        />
        <Button type="submit" size="sm" disabled={!title.trim() || mutation.isPending}>
          添加
        </Button>
      </form>
      {mutation.isError ? (
        <span role="alert">
          {typeof reason === 'string'
            ? reason
            : mutation.error instanceof ApiError
              ? mutation.error.message
              : '保存失败，请重试'}
        </span>
      ) : null}
      {query.isError ? (
        <span role="alert">待办加载失败</span>
      ) : query.data?.items.length === 0 ? (
        <span className={styles.hint!}>暂无待办</span>
      ) : null}
      <ul className={styles.tasks!}>
        {query.data?.items.map((task) => (
          <TaskItem key={task.id} task={task} mutation={mutation} />
        ))}
      </ul>
    </div>
  )
}

interface ProjectTasksProps {
  projectId: string
}

export const ProjectTasks: React.FC<ProjectTasksProps> = ({ projectId }) => {
  const tasks = useTasks({ kind: 'project', id: projectId })
  const [open, setOpen] = useState(false)
  const items = tasks.query.data?.items ?? []
  const total = items.reduce((sum, task) => sum + (task.steps.length || 1), 0)
  const done = items.reduce(
    (sum, task) =>
      sum +
      (task.steps.length ? task.steps.filter((step) => step.done).length : Number(task.status === 'done')),
    0
  )
  return (
    <>
      <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>
        项目待办{total ? ` ${done}/${total}` : ''}
      </Button>
      <Modal title="项目待办" open={open} onOpenChange={setOpen}>
        <TaskList tasks={tasks} />
      </Modal>
    </>
  )
}

interface PetTasksProps {
  petId: string
}

export const PetTasks: React.FC<PetTasksProps> = ({ petId }) => {
  const tasks = useTasks({ kind: 'pet', id: petId })
  return <TaskList tasks={tasks} />
}
