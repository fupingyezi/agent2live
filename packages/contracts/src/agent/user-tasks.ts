import { z } from 'zod'

export const USER_TASK_TOOL_IDS = [
  'task.create',
  'task.list',
  'task.update',
  'task.schedule',
  'task.cancel'
] as const

const id = z.string().min(1).max(128)

const title = z.string().trim().min(1).max(160)

const version = z.number().int().positive()

const steps = z.array(z.object({ title, done: z.boolean() }).strict()).max(32)

export const userTaskScopeSchema = z.object({ kind: z.enum(['pet', 'project', 'debug']), id }).strict()

export type UserTaskScope = z.infer<typeof userTaskScopeSchema>

export const userTaskCreateSchema = z.object({ title, steps: z.array(title).max(32).optional() }).strict()

export const userTaskListSchema = z.object({ offset: z.number().int().nonnegative().optional() }).strict()

export const userTaskPatchSchema = z
  .object({
    title: title.optional(),
    steps: steps.optional(),
    status: z.enum(['open', 'done']).optional()
  })
  .strict()

export const userTaskTimeSchema = z
  .object({
    localTime: z.string().regex(/^[1-9]\d{3}-\d{2}-\d{2}T\d{2}:\d{2}$/),
    timezone: z.string().trim().min(1).max(64),
    repeat: z.enum(['once', 'daily', 'weekly'])
  })
  .strict()

const taskRef = { taskId: id, version }

export const userTaskUpdateSchema = userTaskPatchSchema.extend(taskRef)

export const userTaskScheduleSchema = userTaskTimeSchema.extend(taskRef)

export const userTaskCancelSchema = z.object({ ...taskRef, target: z.enum(['task', 'reminder']) }).strict()

export const userTaskDtoSchema = z
  .object({
    id,
    scope: userTaskScopeSchema,
    title,
    steps,
    status: z.enum(['open', 'done', 'cancelled']),
    version,
    progress: z.string(),
    reminder: userTaskTimeSchema.extend({ id, nextAt: z.number().int().nullable() }).nullable()
  })
  .strict()

export type UserTaskDto = z.infer<typeof userTaskDtoSchema>

export const userTaskParamsSchema = userTaskScopeSchema.extend({ taskId: id })

export const userTaskClaimSchema = z.object({ petId: id.optional() }).strict()

export const userTaskNoticeSchema = z
  .object({ reminderId: id, scheduledAt: z.number().int(), title })
  .strict()

export type UserTaskNotice = z.infer<typeof userTaskNoticeSchema>
