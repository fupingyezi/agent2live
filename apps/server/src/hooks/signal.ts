import { createHash } from 'node:crypto'
import type { HookActivityKind, HookSignal, HookSignalKind } from '@agent2live/contracts'
import type { HookFields } from './fields'

export type HookSource = HookSignal['source']

export interface HookSignalInput {
  source: HookSource
  installationId: string
  deliveryId: string
  observedAt: number
  fields: HookFields
}

const TOOL_ACTIVITY: Record<string, HookActivityKind> = {
  Read: 'read',
  NotebookRead: 'read',
  view_image: 'read',
  Write: 'edit',
  Edit: 'edit',
  MultiEdit: 'edit',
  NotebookEdit: 'edit',
  apply_patch: 'edit',
  Bash: 'run',
  exec_command: 'run',
  shell: 'run',
  write_stdin: 'run',
  Glob: 'search',
  Grep: 'search',
  WebSearch: 'search',
  WebFetch: 'search',
  tool_search: 'search'
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g

function sanitizeId(value: string | undefined): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) return undefined
  if (trimmed.length <= 128 && /^[A-Za-z0-9._:-]+$/.test(trimmed)) return trimmed
  return `h_${createHash('sha256').update(trimmed).digest('hex')}`
}

function projectLabelFromCwd(cwd: string | undefined): string {
  if (cwd === undefined) return 'unknown'
  const cleaned = cwd.replace(CONTROL_CHARS, '').trim()
  if (cleaned.length === 0) return 'unknown'
  const segments = cleaned.split(/[\\/]+/).filter((segment) => segment.length > 0)
  const label = (segments[segments.length - 1] ?? 'unknown').replace(CONTROL_CHARS, '').trim()
  if (label.length === 0) return 'unknown'
  return label.slice(0, 200)
}

function activityOf(toolName: string | undefined): HookActivityKind {
  if (toolName === undefined) return 'other'
  return TOOL_ACTIVITY[toolName] ?? 'other'
}

interface MappedEvent {
  kind: HookSignalKind
  activity: HookActivityKind | null
}

function mapEvent(source: HookSource, fields: HookFields): MappedEvent | null {
  const eventName = fields.hook_event_name
  if (eventName === undefined) return null
  if (source === 'claude') {
    switch (eventName) {
      case 'UserPromptSubmit':
        return { kind: 'submit', activity: null }
      case 'PreToolUse':
        return { kind: 'toolStart', activity: activityOf(fields.tool_name) }
      case 'PostToolUse':
        return { kind: 'toolEnd', activity: activityOf(fields.tool_name) }
      case 'Stop':
        return { kind: 'stop', activity: null }
      case 'SessionEnd':
        return { kind: 'sessionEnd', activity: null }
      case 'Notification':
        return fields.notification_type === 'permission_prompt' ? { kind: 'wait', activity: null } : null
      default:
        return null
    }
  }
  switch (eventName) {
    case 'UserPromptSubmit':
      return { kind: 'submit', activity: null }
    case 'PreToolUse':
      return { kind: 'toolStart', activity: activityOf(fields.tool_name) }
    case 'PostToolUse':
      return { kind: 'toolEnd', activity: activityOf(fields.tool_name) }
    case 'Stop':
      return { kind: 'stop', activity: null }
    case 'SessionEnd':
      return { kind: 'sessionEnd', activity: null }
    default:
      return null
  }
}

/** 把脱敏后的顶层字段映射为版本化信号；未知或未验证的事件直接丢弃。 */
export function buildHookSignal(input: HookSignalInput): HookSignal | null {
  const sessionKey = sanitizeId(input.fields.session_id)
  if (sessionKey === undefined) return null
  const mapped = mapEvent(input.source, input.fields)
  if (mapped === null) return null
  const rawTurnKey = input.source === 'claude' ? input.fields.prompt_id : input.fields.turn_id
  const turnKey = sanitizeId(rawTurnKey)
  const toolEvent = mapped.kind === 'toolStart' || mapped.kind === 'toolEnd'
  const toolUseKey = toolEvent ? sanitizeId(input.fields.tool_use_id) : undefined
  return {
    version: 2,
    source: input.source,
    installationId: input.installationId,
    deliveryId: input.deliveryId,
    sessionKey,
    ...(turnKey === undefined ? {} : { turnKey }),
    ...(toolUseKey === undefined ? {} : { toolUseKey }),
    kind: mapped.kind,
    observedAt: input.observedAt,
    projectLabel: projectLabelFromCwd(input.fields.cwd),
    activity: mapped.activity
  }
}
