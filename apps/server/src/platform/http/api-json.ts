export const API_TIMESTAMP_KEYS: ReadonlySet<string> = new Set([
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
  'modelsRefreshedAt'
])

// 这些字段承载按存储内容原样哈希的业务 JSON：其中的键名可能是 createdAt 等普通数据，
// 转换会破坏客户端按响应内容重算 hash 与整段回写，因此只透传、不递归。
export const API_RAW_JSON_KEYS: ReadonlySet<string> = new Set([
  'state',
  'candidateState',
  'context',
  'evidence',
  'layerState',
  'rigState',
  'canvasTransform',
  'stageValidation',
  'inputManifest',
  'source',
  'validation'
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
}

export function serializeApiTimestamps(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value)) return value.map(serializeApiTimestamps)
  if (!isRecord(value)) return value
  if (Buffer.isBuffer(value)) return value

  const result: Record<string, unknown> = {}
  for (const [key, child] of Object.entries(value)) {
    if (API_RAW_JSON_KEYS.has(key)) {
      result[key] = child
    } else if (API_TIMESTAMP_KEYS.has(key) && typeof child === 'number' && Number.isFinite(child)) {
      result[key] = new Date(child).toISOString()
    } else {
      result[key] = serializeApiTimestamps(child)
    }
  }
  return result
}

export function apiJsonSerializer(payload: unknown): string {
  return JSON.stringify(serializeApiTimestamps(payload))
}
