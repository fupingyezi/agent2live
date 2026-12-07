import type { AgentRunStreamItem } from '@studio/api'
import { sanitizeAgentContent } from '@studio/agent-chat'

/** 轨迹里单独展示的任务粒度：一次模型回复或一次工具调用。 */
export type RunTaskKind = 'model' | 'tool'

export type RunTaskStatus = 'running' | 'completed' | 'error' | 'stopped'

export interface RunTaskView {
  id: string
  kind: RunTaskKind
  label: string
  status: RunTaskStatus
  startedAt: number | null
  endedAt: number | null
  /** 已脱敏的任务输出；模型任务来自逐字流，工具任务来自结果。 */
  content: string
}

/** 逐字流先按原始大小截断，再交给脱敏器规整；避免长跑 run 在投影时处理整段文本。 */
const RAW_CONTENT_LIMIT = 20_000

const MODEL_LABEL = '模型回复'

const TOOL_FALLBACK_LABEL = '执行工具'

const TOOL_LABELS: Record<string, string> = {
  'agent.ask_user': '等待回答',
  'agent.tool_result.read': '读取工具结果',
  'document.read': '读取图层文档',
  'image.generate': '生成图片',
  'image.inspect': '检查图片',
  'image.observe': '观察图片',
  'layer.generate_asset': '生成像素',
  'layer.locate': '定位图层',
  'layer.preview': '渲染修改预览',
  'orchestration.dispatch': '派发子任务',
  'rig.preview_proposals': '预览绑定改动',
  'rig.read_state': '读取绑定文档',
  'sandbox.execute_script': '执行脚本',
  'selection.inspect': '检查选区'
}

interface MutableTask {
  id: string
  kind: RunTaskKind
  label: string
  status: RunTaskStatus
  startedAt: number | null
  endedAt: number | null
  content: string
  rawLength: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function stepIndexOf(payload: Record<string, unknown> | null): number | null {
  const value = payload?.['stepIndex']
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function appendContent(task: MutableTask, text: string): void {
  if (text.length === 0 || task.rawLength >= RAW_CONTENT_LIMIT) return
  const chunk = text.slice(0, RAW_CONTENT_LIMIT - task.rawLength)
  task.content += chunk
  task.rawLength += chunk.length
}

function closeTask(task: MutableTask | null, at: number, status: RunTaskStatus = 'completed'): void {
  if (task === null || task.status !== 'running') return
  task.status = status
  task.endedAt = at
}

function toolResultText(result: unknown): string {
  if (isRecord(result) && result['ok'] === false) {
    const code = textOf(result['code']) ?? 'TOOL_FAILED'
    const detail = textOf(result['detail'])
    return detail === null ? `失败：${code}` : `失败：${code}（${detail}）`
  }
  if (isRecord(result) && result['ok'] === true) return JSON.stringify(result['output']) ?? 'null'
  return JSON.stringify(result) ?? 'null'
}

/**
 * 事件按任务归桶：模型轮次由 stepIndex 归并逐字流，工具调用由 callId 合并整个生命周期。
 * 没有显式标识的旧事件归入最近一个未闭合任务；任务边界始终由 durable 事件关闭。
 */
export function projectRunTasks(events: readonly AgentRunStreamItem[]): RunTaskView[] {
  const tasks: MutableTask[] = []
  const modelByStep = new Map<number, MutableTask>()
  const toolByCall = new Map<string, MutableTask>()
  let openModel: MutableTask | null = null

  const createModel = (stepIndex: number | null, at: number): MutableTask => {
    const existing = stepIndex === null ? null : (modelByStep.get(stepIndex) ?? null)
    if (existing !== null) return existing
    const task: MutableTask = {
      id:
        stepIndex === null
          ? `model:event:${String(tasks.length)}:${String(at)}`
          : `model:step:${String(stepIndex)}`,
      kind: 'model',
      label: MODEL_LABEL,
      status: 'running',
      startedAt: at,
      endedAt: null,
      content: '',
      rawLength: 0
    }
    tasks.push(task)
    if (stepIndex !== null) modelByStep.set(stepIndex, task)
    openModel = task
    return task
  }

  const activeModel = (stepIndex: number | null, at: number): MutableTask => {
    if (stepIndex !== null) {
      const existing = modelByStep.get(stepIndex)
      if (existing !== undefined) return existing
      return createModel(stepIndex, at)
    }
    if (openModel !== null && openModel.status === 'running') return openModel
    return createModel(null, at)
  }

  const createTool = (callId: string, name: string | null, at: number): MutableTask => {
    const existing = toolByCall.get(callId)
    if (existing !== undefined) return existing
    const task: MutableTask = {
      id: `tool:${callId}`,
      kind: 'tool',
      label: name === null ? TOOL_FALLBACK_LABEL : (TOOL_LABELS[name] ?? TOOL_FALLBACK_LABEL),
      status: 'running',
      startedAt: at,
      endedAt: null,
      content: '',
      rawLength: 0
    }
    tasks.push(task)
    toolByCall.set(callId, task)
    return task
  }

  for (const item of events) {
    if (item.kind === 'finished') continue
    const payload = isRecord(item.event.payload) ? item.event.payload : null
    const at = item.event.emittedAt
    const kind = item.event.kind
    if (kind === 'status') {
      if (payload?.['phase'] !== 'thinking') continue
      activeModel(stepIndexOf(payload), at)
      continue
    }
    if (kind === 'message.delta') {
      const text = textOf(payload?.['text'])
      if (text === null) continue
      appendContent(activeModel(stepIndexOf(payload), at), text)
      continue
    }
    if (kind === 'assistant.message') {
      const stepIndex = stepIndexOf(payload)
      const task = stepIndex === null ? (openModel ?? createModel(null, at)) : createModel(stepIndex, at)
      const text = textOf(payload?.['text'])
      if (text !== null && text.trim().length > 0) {
        task.content = ''
        task.rawLength = 0
        appendContent(task, text)
      }
      closeTask(task, at)
      openModel = null
      continue
    }
    if (kind === 'tool.call.requested') {
      closeTask(openModel, at)
      openModel = null
      const call = payload?.['call']
      if (!isRecord(call)) continue
      const callId = textOf(call['id'])
      if (callId === null) continue
      createTool(callId, textOf(call['name']), at)
      continue
    }
    if (
      kind === 'tool.call.started' ||
      kind === 'tool.call.completed' ||
      kind === 'tool.call.decided' ||
      kind === 'tool.result'
    ) {
      const callId = textOf(payload?.['callId'])
      if (callId === null) continue
      const task = createTool(callId, null, at)
      if (kind === 'tool.call.decided' && payload?.['outcome'] === 'deny') {
        closeTask(task, at, 'error')
      }
      if (kind === 'tool.result') {
        const result = payload?.['result']
        appendContent(task, toolResultText(result))
        closeTask(task, at, isRecord(result) && result['ok'] === false ? 'error' : 'completed')
      }
      continue
    }
    if (kind === 'error') {
      for (let index = tasks.length - 1; index >= 0; index -= 1) {
        const task = tasks[index]
        if (task !== undefined && task.status === 'running') {
          closeTask(task, at, 'error')
          break
        }
      }
    }
  }

  return tasks.map((task) => ({
    id: task.id,
    kind: task.kind,
    label: task.label,
    status: task.status,
    startedAt: task.startedAt,
    endedAt: task.endedAt,
    content: sanitizeAgentContent(task.content)
  }))
}
