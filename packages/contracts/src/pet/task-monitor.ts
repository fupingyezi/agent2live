import { z } from 'zod'

/** 可监控的外部 Agent 来源。 */
export const EXTERNAL_TASK_SOURCES = ['claude', 'codex'] as const
/** 外部任务状态：unknown 用于适配器无法判定实际状态的场景。 */
export const EXTERNAL_TASK_STATUSES = [
  'working',
  'waiting',
  'completed',
  'failed',
  'cancelled',
  'unknown'
] as const

export const externalTaskSourceSchema = z.enum(EXTERNAL_TASK_SOURCES)
export const externalTaskStatusSchema = z.enum(EXTERNAL_TASK_STATUSES)

const timestampSchema = z.number().int().nonnegative()

/** 适配器只能上报已经归一化的字段；缺失活动描述或时长的事件不能进入投影。 */
export const normalizedExternalTaskEventSchema = z
  .object({
    eventId: z.string().min(1).max(128),
    source: externalTaskSourceSchema,
    externalRunId: z.string().min(1).max(128),
    projectLabel: z.string().min(1).max(200),
    activityLabel: z.string().min(1).max(200).nullable(),
    status: externalTaskStatusSchema,
    startedAt: timestampSchema,
    updatedAt: timestampSchema,
    durationMs: timestampSchema
  })
  .strict()

export type NormalizedExternalTaskEvent = z.infer<typeof normalizedExternalTaskEventSchema>

/**
 * 归一化的外部任务投影。
 * eventId 用于去重；rowVersion 随状态更新递增，供状态栏按版本刷新。
 */
export const externalTaskDtoSchema = z
  .object({
    id: z.string().min(1).max(64),
    source: externalTaskSourceSchema,
    externalRunId: z.string().min(1).max(128),
    eventId: z.string().min(1).max(128),
    projectLabel: z.string().min(1).max(200),
    activityLabel: z.string().min(1).max(200).nullable(),
    status: externalTaskStatusSchema,
    startedAt: timestampSchema,
    updatedAt: timestampSchema,
    durationMs: timestampSchema,
    completedAt: timestampSchema.nullable(),
    rowVersion: z.number().int().min(1)
  })
  .strict()

export type ExternalTaskDto = z.infer<typeof externalTaskDtoSchema>

export const externalTaskSourceHealthSchema = z
  .object({
    source: externalTaskSourceSchema,
    available: z.boolean(),
    reasonCode: z.string().min(1).max(128).nullable(),
    lastSyncAt: timestampSchema.nullable()
  })
  .strict()

export type ExternalTaskSourceHealth = z.infer<typeof externalTaskSourceHealthSchema>

export interface ExternalTaskListResult {
  available: boolean
  items: ExternalTaskDto[]
  sources: ExternalTaskSourceHealth[]
}

export const petMonitorSettingsSchema = z
  .object({
    petId: z.string().min(1).max(64),
    statusBarEnabled: z.boolean(),
    completeAlertEnabled: z.boolean(),
    rowVersion: z.number().int().min(1),
    updatedAt: timestampSchema
  })
  .strict()

export type PetMonitorSettings = z.infer<typeof petMonitorSettingsSchema>

export const patchPetMonitorSettingsInputSchema = z
  .object({
    statusBarEnabled: z.boolean().optional(),
    completeAlertEnabled: z.boolean().optional()
  })
  .strict()
  .refine((value) => value.statusBarEnabled !== undefined || value.completeAlertEnabled !== undefined, {
    message: 'PATCH_EMPTY'
  })

export type PatchPetMonitorSettingsInput = z.infer<typeof patchPetMonitorSettingsInputSchema>

/**
 * 事件入库结果：deduplicated 表示重复事件被忽略，completedTransition 表示本次导致任务进入终态。
 * 调用方据此决定是否触发完成提醒。
 */
export const ingestExternalTaskResultSchema = z
  .object({
    accepted: z.boolean(),
    deduplicated: z.boolean(),
    completedTransition: z.boolean()
  })
  .strict()

export type IngestExternalTaskResult = z.infer<typeof ingestExternalTaskResultSchema>
