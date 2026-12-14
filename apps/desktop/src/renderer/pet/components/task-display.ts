import type { PetTaskDto } from '../api'

export const TASK_SOURCE_LABEL: Record<PetTaskDto['source'], string> = {
  claude: 'Claude Code',
  codex: 'Codex'
}

/** 事件载荷里的来源是开放字符串，未知来源回退为原始值。 */
export function taskSourceLabel(source: string): string {
  return source in TASK_SOURCE_LABEL ? TASK_SOURCE_LABEL[source as PetTaskDto['source']] : source
}

/** 头顶状态条使用“工作中”，任务面板使用“运行中”，两处文案与设计稿一致。 */
export const TASK_STRIP_STATUS_LABEL: Record<PetTaskDto['status'], string> = {
  working: '工作中',
  waiting: '等待输入',
  completed: '已完成',
  failed: '已失败',
  cancelled: '已取消',
  unknown: '未知'
}

export const TASK_PANEL_STATUS_LABEL: Record<PetTaskDto['status'], string> = {
  working: '运行中',
  waiting: '等待输入',
  completed: '已完成',
  failed: '已失败',
  cancelled: '已取消',
  unknown: '未知'
}

function pad2(value: number): string {
  return String(value).padStart(2, '0')
}

export function formatTaskDuration(durationMs: number): string {
  const totalSeconds = Math.floor(durationMs / 1000)
  return `${pad2(Math.floor(totalSeconds / 3600))}:${pad2(Math.floor((totalSeconds % 3600) / 60))}:${pad2(totalSeconds % 60)}`
}

export function formatTaskClock(iso: string): string {
  return new Date(iso).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
}

/** 进行中的任务展示累计时长，已结束的任务展示结束时刻。 */
export function taskRowTime(item: PetTaskDto): string {
  if (item.status === 'completed' || item.status === 'failed' || item.status === 'cancelled') {
    return item.completedAt === null ? formatTaskClock(item.updatedAt) : formatTaskClock(item.completedAt)
  }
  return formatTaskDuration(item.durationMs)
}
