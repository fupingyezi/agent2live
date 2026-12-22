import type Database from 'better-sqlite3'
import { z } from 'zod'
import {
  hashCanonical,
  newId,
  userTaskDtoSchema,
  type UserTaskDto,
  type UserTaskNotice,
  type UserTaskScope,
  type userTaskCancelSchema,
  type userTaskCreateSchema,
  type userTaskScheduleSchema,
  type userTaskUpdateSchema
} from '@agent2live/contracts'
import { AppError } from '../../platform/errors'
import type { Clock } from '../../platform/services/clock'
import type { IdempotencyService } from '../../platform/services/idempotency'
import type { JobEngine } from '../../platform/jobs/engine'
import type { JobDefinition } from '../../platform/jobs/types'
import { firstOccurrence, nextOccurrence } from './user-task-time'

export const USER_TASK_JOB_TYPE = 'user.task.reminder'

const deliverySchema = z.object({ id: z.string(), at: z.number().int() }).strict()

type Delivery = z.infer<typeof deliverySchema>

type Reminder = NonNullable<UserTaskDto['reminder']>

interface TaskRow {
  id: string
  title: string
  status: UserTaskDto['status']
  steps_json: string
  row_version: number
  reminder_id: string | null
  next_at: number | null
  local_time: string
  timezone: string
  repeat_rule: Reminder['repeat']
}

interface TaskDeps {
  db: Database.Database
  clock: Clock
  idempotency: IdempotencyService
}

const SELECT_TASK = `select t.*,r.id as reminder_id,r.local_time,r.timezone,r.repeat_rule,r.next_at
 from user_tasks t left join user_task_reminders r on r.task_id=t.id
 where t.scope_kind=? and t.scope_id=?`

const ACTIVE_REMINDERS = `from user_task_reminders r join user_tasks t on t.id=r.task_id
 join user_task_owners o on o.kind=t.scope_kind and o.id=t.scope_id where t.status='open'`

function dto(scope: UserTaskScope, row: TaskRow): UserTaskDto {
  const steps = JSON.parse(row.steps_json) as UserTaskDto['steps']
  const done = steps.filter((step) => step.done).length
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    scope,
    version: row.row_version,
    steps,
    progress: steps.length ? `${done}/${steps.length}` : row.status === 'done' ? '1/1' : '0/1',
    reminder:
      row.reminder_id === null
        ? null
        : {
            id: row.reminder_id,
            localTime: row.local_time,
            timezone: row.timezone,
            repeat: row.repeat_rule,
            nextAt: row.next_at
          }
  }
}

function missing(): never {
  throw new AppError('RESOURCE_NOT_FOUND', { resource: 'userTask' })
}

export class UserTaskService {
  private timer: NodeJS.Timeout | null = null

  constructor(private readonly deps: TaskDeps) {}

  private assertOwner(scope: UserTaskScope): void {
    if (
      !this.deps.db.prepare('select 1 from user_task_owners where kind=? and id=?').get(scope.kind, scope.id)
    )
      missing()
  }

  private get(scope: UserTaskScope, id: string): UserTaskDto {
    const row = this.deps.db.prepare(SELECT_TASK + ' and t.id=?').get(scope.kind, scope.id, id) as
      | TaskRow
      | undefined
    if (!row) missing()
    return dto(scope, row)
  }

  list(scope: UserTaskScope, limit = -1, offset = 0): UserTaskDto[] {
    this.assertOwner(scope)
    const rows = this.deps.db
      .prepare(
        SELECT_TASK + " and t.status!='cancelled' order by t.created_at desc,t.id desc limit ? offset ?"
      )
      .all(scope.kind, scope.id, limit, offset) as TaskRow[]
    return rows.map((row) => dto(scope, row))
  }

  private write(
    scope: UserTaskScope,
    key: string,
    operation: string,
    input: unknown,
    execute: () => string
  ): UserTaskDto {
    this.assertOwner(scope)
    const { response } = this.deps.idempotency.run(
      `userTask:${scope.kind}:${scope.id}`,
      key,
      hashCanonical({ operation, input }),
      () => ({
        status: 200,
        body: this.get(scope, execute())
      }),
      // 恢复旧会话时仍可能重试创建，其他写入另有版本校验。
      operation === 'create' ? { ttlMs: Number.MAX_SAFE_INTEGER } : {}
    )
    return userTaskDtoSchema.parse(response.body)
  }

  create(scope: UserTaskScope, input: z.infer<typeof userTaskCreateSchema>, key: string): UserTaskDto {
    return this.write(scope, key, 'create', input, () => {
      const id = newId('userTask')
      const now = this.deps.clock.now()
      const steps = (input.steps ?? []).map((title) => ({ title, done: false }))
      this.deps.db
        .prepare(
          `insert into user_tasks(id,scope_kind,scope_id,title,steps_json,status,created_at,updated_at)
 values (?,?,?,?,?,'open',?,?)`
        )
        .run(id, scope.kind, scope.id, input.title, JSON.stringify(steps), now, now)
      return id
    })
  }

  private change(
    scope: UserTaskScope,
    key: string,
    operation: string,
    input: { taskId: string; version: number },
    apply: (task: UserTaskDto) => void
  ): UserTaskDto {
    return this.write(scope, key, operation, input, () => {
      const task = this.get(scope, input.taskId)
      if (task.status === 'cancelled') missing()
      if (task.version !== input.version)
        throw new AppError('ROW_VERSION_CONFLICT', { expected: input.version, actual: task.version })
      apply(task)
      this.deps.db
        .prepare(
          'update user_tasks set title=?,steps_json=?,status=?,updated_at=?,row_version=row_version+1 where id=?'
        )
        .run(task.title, JSON.stringify(task.steps), task.status, this.deps.clock.now(), task.id)
      if (task.status !== 'open' || !task.reminder)
        this.deps.db.prepare('delete from user_task_reminders where task_id=?').run(task.id)
      return task.id
    })
  }

  update(scope: UserTaskScope, input: z.infer<typeof userTaskUpdateSchema>, key: string): UserTaskDto {
    return this.change(scope, key, 'update', input, (task) => {
      if (!input.status && !input.title && !input.steps)
        throw new AppError('REQUEST_INVALID', { reason: '请指定要更新的内容' })
      task.title = input.title ?? task.title
      task.steps = input.steps ?? task.steps
      if (input.status === 'done') task.steps = task.steps.map((step) => ({ ...step, done: true }))
      if (input.status === 'open' && !input.steps && task.status === 'done')
        task.steps = task.steps.map((step) => ({ ...step, done: false }))
      if (input.steps || input.status)
        task.status = task.steps.length
          ? task.steps.every((step) => step.done)
            ? 'done'
            : 'open'
          : (input.status ?? 'open')
    })
  }

  schedule(scope: UserTaskScope, input: z.infer<typeof userTaskScheduleSchema>, key: string): UserTaskDto {
    return this.change(scope, key, 'schedule', input, (task) => {
      if (task.status !== 'open') throw new AppError('REQUEST_INVALID', { reason: '请先重新打开待办' })
      const nextAt = firstOccurrence(input, this.deps.clock.now())
      const id = newId('userReminder')
      const { localTime, timezone, repeat } = input
      task.reminder = { id, localTime, timezone, repeat, nextAt }
      this.deps.db
        .prepare(
          `insert into user_task_reminders(id,task_id,local_time,timezone,repeat_rule,next_at)
 values(?,?,?,?,?,?) on conflict(task_id) do update set id=excluded.id,local_time=excluded.local_time,
 timezone=excluded.timezone,repeat_rule=excluded.repeat_rule,next_at=excluded.next_at,pending_at=null`
        )
        .run(id, task.id, localTime, timezone, repeat, nextAt)
    })
  }

  cancel(scope: UserTaskScope, input: z.infer<typeof userTaskCancelSchema>, key: string): UserTaskDto {
    return this.change(scope, key, 'cancel', input, (task) => {
      if (input.target === 'task') task.status = 'cancelled'
      task.reminder = null
    })
  }

  start(jobs: JobEngine): void {
    if (this.timer) return
    this.scan(jobs)
    this.timer = setInterval(() => {
      try {
        this.scan(jobs)
      } catch {
        console.warn('待办提醒扫描失败，将稍后重试')
      }
    }, 10_000)
    this.timer.unref()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
  }

  scan(jobs: JobEngine): void {
    const due = this.deps.db
      .prepare(`select r.id,r.next_at as at ${ACTIVE_REMINDERS} and r.next_at<=? order by r.next_at`)
      .all(this.deps.clock.now()) as Delivery[]
    for (const payload of due)
      jobs.enqueue({
        type: USER_TASK_JOB_TYPE,
        payload,
        idempotencyKey: `userReminder:${payload.id}:${payload.at}`
      })
  }

  job(): JobDefinition<Delivery> {
    return {
      type: USER_TASK_JOB_TYPE,
      payloadSchema: deliverySchema,
      sideEffect: 'idempotent',
      maxAttempts: 5,
      timeoutMs: 5000,
      run: async ({ payload }) => this.deliver(payload)
    }
  }

  private deliver({ id, at }: Delivery): boolean {
    const { db, clock } = this.deps
    return db.transaction(() => {
      const row = db
        .prepare(
          `select r.task_id,r.local_time as localTime,r.timezone,r.repeat_rule as repeat
 ${ACTIVE_REMINDERS} and r.id=? and r.next_at=?`
        )
        .get(id, at) as (Reminder & { task_id: string }) | undefined
      if (!row) return false
      const next = nextOccurrence(row, Math.max(at, clock.now()))
      db.prepare('update user_task_reminders set pending_at=?,next_at=? where id=?').run(at, next, id)
      db.prepare('update user_tasks set row_version=row_version+1 where id=?').run(row.task_id)
      return true
    })()
  }

  /** 只在界面可展示时领取。取消和领取使用同一事务边界，重复请求不会再次取出。 */
  claim(petId?: string): UserTaskNotice[] {
    const { db } = this.deps
    return db.transaction(() => {
      const filter = petId === undefined ? "t.scope_kind!='pet'" : "t.scope_kind='pet' and t.scope_id=?"
      const notices = db
        .prepare(
          `select r.id as reminderId,r.pending_at as scheduledAt,t.title ${ACTIVE_REMINDERS}
 and r.pending_at is not null and (r.next_at is null or r.next_at>?)
 and ${filter} order by r.pending_at limit 1`
        )
        .all(this.deps.clock.now(), ...(petId === undefined ? [] : [petId])) as UserTaskNotice[]
      for (const notice of notices) {
        db.prepare('update user_task_reminders set pending_at=null where id=?').run(notice.reminderId)
        db.prepare('delete from user_task_reminders where id=? and next_at is null').run(notice.reminderId)
      }
      return notices
    })()
  }
}
