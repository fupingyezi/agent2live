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

/** Hook 信号种类；只覆盖已验证可注册的事件语义。 */
export const HOOK_SIGNAL_KINDS = [
  'submit',
  'toolStart',
  'toolEnd',
  'wait',
  'stop',
  'interrupt',
  'sessionEnd',
  'failure'
] as const

/** 工具活动分类，由 reporter 按固定工具名映射，服务端生成展示文案。 */
export const HOOK_ACTIVITY_KINDS = ['read', 'edit', 'run', 'search', 'other'] as const

/** 来源安装与配置状态，由 main 校准后同步，不包含运行期是否收到过信号。 */
export const EXTERNAL_TASK_SOURCE_CONFIG_STATES = [
  'unsupported',
  'not_installed',
  'pending_trust',
  'installed',
  'error'
] as const

/** 来源综合状态：active 由 sidecar 依据有效信号观测得出。 */
export const EXTERNAL_TASK_SOURCE_STATUSES = [
  'unsupported',
  'not_installed',
  'pending_trust',
  'installed',
  'active',
  'error'
] as const

export const externalTaskSourceSchema = z.enum(EXTERNAL_TASK_SOURCES)
export const externalTaskStatusSchema = z.enum(EXTERNAL_TASK_STATUSES)
export const hookSignalKindSchema = z.enum(HOOK_SIGNAL_KINDS)
export const hookActivityKindSchema = z.enum(HOOK_ACTIVITY_KINDS)
export const externalTaskSourceConfigStateSchema = z.enum(EXTERNAL_TASK_SOURCE_CONFIG_STATES)
export const externalTaskSourceStatusSchema = z.enum(EXTERNAL_TASK_SOURCE_STATUSES)

export type ExternalTaskSource = z.infer<typeof externalTaskSourceSchema>
export type HookSignalKind = z.infer<typeof hookSignalKindSchema>
export type HookActivityKind = z.infer<typeof hookActivityKindSchema>
export type ExternalTaskSourceConfigState = z.infer<typeof externalTaskSourceConfigStateSchema>
export type ExternalTaskSourceStatus = z.infer<typeof externalTaskSourceStatusSchema>

const timestampSchema = z.number().int().nonnegative()
const hookIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/)
const hookDeliveryIdSchema = z
  .string()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9._:-]+$/)

/** 私有运行时描述文件名；main 与 sidecar 在数据目录 runtime 下共享该固定位置。 */
export const HOOK_RUNTIME_DESCRIPTOR_FILENAME = 'hook-reporter.json'

/** reporter 上报的版本化 Hook 信号；不携带 prompt、消息、工具输入输出或完整路径。 */
export const hookSignalSchema = z
  .object({
    version: z.literal(2),
    source: externalTaskSourceSchema,
    installationId: hookIdSchema,
    deliveryId: hookDeliveryIdSchema,
    sessionKey: hookIdSchema,
    turnKey: hookIdSchema.optional(),
    nativeEventKey: hookIdSchema.optional(),
    toolUseKey: hookIdSchema.optional(),
    kind: hookSignalKindSchema,
    observedAt: timestampSchema,
    projectLabel: z
      .string()
      .min(1)
      .max(200)
      .refine((value) => !/[\u0000-\u001f\u007f]/.test(value), { message: 'control characters' }),
    activity: hookActivityKindSchema.nullable()
  })
  .strict()

export type HookSignal = z.infer<typeof hookSignalSchema>

/** main 通过受限 IPC 同步给 sidecar 的来源安装状态；available 只能由 sidecar 观测得出。 */
export const patchExternalTaskSourceInputSchema = z
  .object({
    enabled: z.boolean(),
    installationId: hookIdSchema.nullable(),
    configState: externalTaskSourceConfigStateSchema,
    reasonCode: z.string().min(1).max(128).nullable()
  })
  .strict()
  .refine((value) => value.configState !== 'installed' || value.installationId !== null, {
    message: 'installed source requires an installation id',
    path: ['installationId']
  })

export type PatchExternalTaskSourceInput = z.infer<typeof patchExternalTaskSourceInputSchema>

/** 来源完整状态：安装意图、配置状态和观测出的可用性。 */
export const externalTaskSourceDtoSchema = z
  .object({
    source: externalTaskSourceSchema,
    enabled: z.boolean(),
    installationId: hookIdSchema.nullable(),
    configState: externalTaskSourceConfigStateSchema,
    reasonCode: z.string().min(1).max(128).nullable(),
    status: externalTaskSourceStatusSchema,
    available: z.boolean(),
    lastSyncAt: timestampSchema.nullable(),
    rowVersion: z.number().int().min(1),
    updatedAt: timestampSchema
  })
  .strict()

export type ExternalTaskSourceDto = z.infer<typeof externalTaskSourceDtoSchema>

export const externalTaskSourceListResultSchema = z
  .object({
    items: z.array(externalTaskSourceDtoSchema)
  })
  .strict()

export type ExternalTaskSourceListResult = z.infer<typeof externalTaskSourceListResultSchema>

/** sidecar 原子发布的私有运行时描述文件；reporter 只读取其中的回环地址与来源凭证。 */
export const hookRuntimeDescriptorFileSchema = z
  .object({
    schemaVersion: z.literal('hook-runtime/1'),
    baseUrl: z
      .string()
      .url()
      .refine(
        (value) => {
          try {
            const parsed = new URL(value)
            return parsed.protocol === 'http:' && parsed.hostname === '127.0.0.1'
          } catch {
            return false
          }
        },
        { message: 'loopback http baseUrl required' }
      ),
    sources: z
      .object({
        claude: z
          .object({
            installationId: hookIdSchema,
            credential: z.string().min(16).max(256)
          })
          .strict()
          .optional(),
        codex: z
          .object({
            installationId: hookIdSchema,
            credential: z.string().min(16).max(256)
          })
          .strict()
          .optional()
      })
      .strict()
  })
  .strict()

export type HookRuntimeDescriptorFile = z.infer<typeof hookRuntimeDescriptorFileSchema>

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
    expiresInMs: timestampSchema.nullable(),
    rowVersion: z.number().int().min(1)
  })
  .strict()

export type ExternalTaskDto = z.infer<typeof externalTaskDtoSchema>

export const externalTaskSourceHealthSchema = z
  .object({
    source: externalTaskSourceSchema,
    status: externalTaskSourceStatusSchema,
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
