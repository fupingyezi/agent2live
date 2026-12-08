import { AppError } from '../errors'

/** replay cursor 只接受非负安全整数，空值从开始位置回放。 */
export function parseAfterCursor(value: string | undefined): number {
  const cursor = Number(value ?? '0')
  if (!Number.isSafeInteger(cursor) || cursor < 0) {
    throw new AppError('REQUEST_INVALID', { reason: 'after must be a non-negative integer' })
  }
  return cursor
}
