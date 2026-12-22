/**
 * 序列化为 ISO 字符串的时间字段名。
 * 数据库内部用 epoch 毫秒整数，对外 DTO 统一转 ISO 字符串；只转换名单内的键，其余 number 保持不变。
 */
const API_TIMESTAMP_KEY_NAMES = [
  'createdAt',
  'updatedAt',
  'deletedAt',
  'completedAt',
  'startedAt',
  'finishedAt',
  'cancelRequestedAt',
  'nextAttemptAt',
  'detachedAt',
  'expiresAt',
  'acceptedAt',
  'activatedAt',
  'appliedAt',
  'resolvedAt',
  'undoneAt',
  'discardedAt',
  'publishedAt',
  'lastSeenAt',
  'releasedAt',
  'lastStartedAt',
  'lastSyncAt',
  'modelsRefreshedAt'
] as const

export type ApiTimestampKey = (typeof API_TIMESTAMP_KEY_NAMES)[number]

export const API_TIMESTAMP_KEYS: ReadonlySet<string> = new Set(API_TIMESTAMP_KEY_NAMES)

/** 单个时间戳字段由 number 变为 string，nullable 时保留 null。 */
type IsoTimestamp<T> = T extends number ? string : T extends number | null ? string | null : T

/**
 * 递归把一个 DTO 类型里名为时间戳键的字段改为 ISO 字符串类型。
 * 数组与嵌套对象逐层展开，基本类型原样返回，用于标注对外响应与内部行类型的差异。
 */
export type WithIsoTimestamps<T> = T extends string | number | boolean | bigint | symbol | null | undefined
  ? T
  : T extends ReadonlyArray<infer U>
    ? Array<WithIsoTimestamps<U>>
    : T extends object
      ? {
          [K in keyof T]: K extends ApiTimestampKey ? IsoTimestamp<T[K]> : WithIsoTimestamps<T[K]>
        }
      : T
