import type { RunPhase, ToolCategory } from './run-types'

export interface ToolCopy {
  label: string
  category: ToolCategory
  silent: boolean
  target: string | null
}

interface ToolSpec {
  category: ToolCategory
  action: string
  targets: readonly string[]
}

export const TOOL_CATEGORY_LABELS: Record<ToolCategory, string> = {
  dispatch: '派发',
  generate: '生成',
  inspect: '检查',
  locate: '定位',
  preview: '预览',
  read: '读取',
  code: '脚本',
  questions: '询问',
  tools: '工具'
}

const TOOL_SPECS: Record<string, ToolSpec> = {
  'orchestration.dispatch': { category: 'dispatch', action: '派发', targets: ['label', 'task'] },
  'image.generate': { category: 'generate', action: '生成图片', targets: ['layerName', 'prompt'] },
  'image.inspect': { category: 'inspect', action: '检查图片', targets: [] },
  'image.observe': { category: 'inspect', action: '观察图片', targets: [] },
  'layer.generate_asset': {
    category: 'generate',
    action: '生成图层像素',
    targets: ['layerName', 'layerId']
  },
  'layer.locate': { category: 'locate', action: '定位图层', targets: ['query', 'layerName'] },
  'layer.preview': { category: 'preview', action: '生成预览', targets: [] },
  'document.read': { category: 'read', action: '读取文档', targets: ['documentKind'] },
  'rig.read_state': { category: 'read', action: '读取绑定状态', targets: [] },
  'rig.preview_proposals': { category: 'preview', action: '预览绑定改动', targets: [] },
  'selection.inspect': { category: 'inspect', action: '检查选区', targets: [] },
  'sandbox.execute_script': { category: 'code', action: '执行脚本', targets: ['purpose', 'description'] },
  'agent.ask_user': { category: 'questions', action: '等待回答', targets: [] },
  'agent.tool_result.read': { category: 'read', action: '读取工具结果', targets: [] },
  'artifact.read': { category: 'read', action: '读取产物', targets: [] },
  'skill.read_instructions': { category: 'read', action: '读取 Skill', targets: ['skillId'] },
  'skill.read_reference': { category: 'read', action: '读取 Skill', targets: ['skillId'] }
}

const SILENT_TOOLS = new Set(['agent.tool_result.read', 'skill.read_instructions', 'skill.read_reference'])

const TARGET_LIMIT = 40
const GENERIC_TARGET_FIELDS = [
  'description',
  'title',
  'task',
  'objective',
  'prompt',
  'query',
  'pattern'
] as const

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length === 0 ? null : trimmed
}

function firstLine(value: string): string {
  return (value.split('\n', 1)[0] ?? value).trim()
}

function truncate(value: string): string {
  return value.length <= TARGET_LIMIT ? value : `${value.slice(0, TARGET_LIMIT)}…`
}

function targetOf(name: string, args: Record<string, unknown> | null): string | null {
  if (args === null) return null
  if (name === 'orchestration.dispatch') {
    const value = textOf(args['label']) ?? textOf(args['task'])
    return value === null ? null : truncate(firstLine(value))
  }
  const spec = TOOL_SPECS[name]
  const fields = spec?.targets ?? GENERIC_TARGET_FIELDS
  for (const field of fields) {
    const value = textOf(args[field])
    if (value !== null) return truncate(firstLine(value))
  }
  return null
}

function isActivePhase(phase: RunPhase): boolean {
  return phase === 'pending' || phase === 'running'
}

/** 同一工具在运行中和完成后共用动作词，只切换时态。 */
export function toolCopy(name: string, args: Record<string, unknown> | null, phase: RunPhase): ToolCopy {
  const spec = TOOL_SPECS[name]
  const target = targetOf(name, args)
  if (spec === undefined) {
    return {
      label: target === null ? name : `${name} · ${target}`,
      category: 'tools',
      silent: false,
      target
    }
  }
  if (name === 'orchestration.dispatch') {
    const fallback = isActivePhase(phase) ? '正在派发子任务' : '派发子任务'
    return {
      label: target ?? fallback,
      category: 'dispatch',
      silent: false,
      target
    }
  }
  const action = isActivePhase(phase) ? `正在${spec.action}` : spec.action
  return {
    label: target === null ? action : `${action} · ${target}`,
    category: spec.category,
    silent: SILENT_TOOLS.has(name),
    target
  }
}

function durationLabel(value: unknown): string | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  const seconds = value / 1000
  if (seconds < 10) return `${seconds.toFixed(1)}s`
  if (seconds < 60) return `${String(Math.round(seconds))}s`
  return `${String(Math.floor(seconds / 60))}m`
}

function shortText(value: unknown, limit = 80): string | null {
  const text = textOf(value)
  if (text === null) return null
  const line = firstLine(text)
  return line.length <= limit ? line : `${line.slice(0, limit)}…`
}

/** 结果摘要只取稳定字段；原始结构留在展开体，不进入折叠标题。 */
export function toolResultSummary(name: string, result: unknown): string | null {
  if (isRecord(result) && result['ok'] === false) {
    const code = textOf(result['code']) ?? 'TOOL_FAILED'
    const detail = shortText(result['detail'])
    return detail === null ? `失败 · ${code}` : `失败 · ${code}（${detail}）`
  }
  const output = isRecord(result) && result['ok'] === true ? result['output'] : result
  if (name === 'orchestration.dispatch' && isRecord(output)) {
    const status = textOf(output['status'])
    const statusText =
      status === 'completed'
        ? '完成'
        : status === 'failed'
          ? '失败'
          : status === 'cancelled'
            ? '已停止'
            : status === 'unknown_outcome'
              ? '结果未知'
              : status
    const duration = durationLabel(output['durationMs'])
    const errorCode = textOf(output['errorCode'])
    const parts = [statusText, duration].filter((value): value is string => value !== null)
    if (parts.length === 0) return errorCode
    return errorCode === null ? parts.join(' · ') : `${parts.join(' · ')} · ${errorCode}`
  }
  if (isRecord(output)) {
    for (const field of ['summary', 'message', 'title']) {
      const value = shortText(output[field])
      if (value !== null) return value
    }
    for (const field of ['layerCount', 'candidateCount', 'count', 'itemCount']) {
      const value = output[field]
      if (typeof value === 'number' && Number.isFinite(value)) return `${String(value)} 项`
    }
    for (const field of ['layers', 'candidates', 'items', 'changes']) {
      const value = output[field]
      if (Array.isArray(value)) return `${String(value.length)} 项`
    }
  }
  return null
}
