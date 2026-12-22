import type { UserTaskDto } from '@agent2live/contracts'
import { clockTime } from './basic-tools'
import { AppError } from '../../platform/errors'

type Schedule = Pick<NonNullable<UserTaskDto['reminder']>, 'localTime' | 'timezone' | 'repeat'>

const DAY = 86_400_000

/** 在目标日期两侧取偏移量，反向校验当地时间。跳时无解，回拨可能有两个解。 */
function wallTimes(localTime: string, timezone: string): number[] {
  const wall = Date.parse(localTime + ':00Z')
  if (!Number.isFinite(wall) || new Date(wall).toISOString().slice(0, 16) !== localTime) return []
  const offsets = new Set([wall - DAY, wall + DAY].map((at) => clockTime(at, timezone).iso.slice(-6)))
  return [...offsets]
    .map((offset) => Date.parse(localTime + ':00' + offset))
    .filter((at) => Number.isFinite(at) && clockTime(at, timezone).iso.slice(0, 16) === localTime)
    .sort((a, b) => a - b)
}

export function firstOccurrence(input: Schedule, now: number): number {
  let times: number[]
  try {
    times = wallTimes(input.localTime, input.timezone)
  } catch {
    throw new AppError('REQUEST_INVALID', { reason: '请确认提醒时区' })
  }
  if (times.length !== 1 || times[0]! <= now)
    throw new AppError('REQUEST_INVALID', { reason: '请确认有效且无歧义的未来提醒时间' })
  return times[0]!
}

/** 按日历而非固定毫秒数推进，跳过不存在的当地时间，回拨日只提醒一次。 */
export function nextOccurrence(input: Schedule, now: number): number | null {
  if (input.repeat === 'once') return null
  const anchor = Date.parse(input.localTime.slice(0, 10))
  const today = Date.parse(clockTime(now, input.timezone).date)
  const period = (input.repeat === 'weekly' ? 7 : 1) * DAY
  const first = anchor + Math.ceil((today - anchor) / period) * period
  for (let i = 0; i < 3; i++) {
    const date = new Date(first + i * period).toISOString().slice(0, 10)
    const [at] = wallTimes(date + input.localTime.slice(10), input.timezone)
    if (at !== undefined && at > now) return at
  }
  throw new AppError('REQUEST_INVALID', { reason: '无法确定下一次提醒时间' })
}
