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
  'modelsRefreshedAt'
] as const

export type ApiTimestampKey = (typeof API_TIMESTAMP_KEY_NAMES)[number]

export const API_TIMESTAMP_KEYS: ReadonlySet<string> = new Set(API_TIMESTAMP_KEY_NAMES)

type IsoTimestamp<T> = T extends number ? string : T extends number | null ? string | null : T

export type WithIsoTimestamps<T> = T extends string | number | boolean | bigint | symbol | null | undefined
  ? T
  : T extends ReadonlyArray<infer U>
    ? Array<WithIsoTimestamps<U>>
    : T extends object
      ? {
          [K in keyof T]: K extends ApiTimestampKey ? IsoTimestamp<T[K]> : WithIsoTimestamps<T[K]>
        }
      : T
