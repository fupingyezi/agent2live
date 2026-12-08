import {
  agentOperationDtoSchema,
  type AgentOperationContentDto,
  type AgentOperationDto
} from '@agent2live/contracts'
import type { AgentRunStreamItem } from '@studio/api'
import type { AgentRunView, RunDensity, RunViewBody, RunViewIcon, RunViewRow } from './run-view'

interface StepGroup {
  stepIndex: number
  title: string
  reasoning: string | null
  operations: AgentOperationDto[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function assistantTitles(events: readonly AgentRunStreamItem[]): Map<number, string> {
  const titles = new Map<number, string>()
  for (const item of events) {
    if (item.kind !== 'durable' || item.event.kind !== 'assistant.message') continue
    if (!isRecord(item.event.payload)) continue
    const stepIndex = item.event.payload['stepIndex']
    const text = item.event.payload['text']
    if (typeof stepIndex !== 'number' || typeof text !== 'string') continue
    const firstLine = text.trim().split('\n', 1)[0]?.trim() ?? ''
    if (firstLine.length > 0) titles.set(stepIndex, firstLine)
  }
  return titles
}

function latestOperations(events: readonly AgentRunStreamItem[]): AgentOperationDto[] {
  const byId = new Map<string, AgentOperationDto>()
  for (const item of events) {
    if (item.kind !== 'durable') continue
    if (
      item.event.kind !== 'operation.started' &&
      item.event.kind !== 'operation.updated' &&
      item.event.kind !== 'operation.finished'
    ) {
      continue
    }
    if (!isRecord(item.event.payload)) continue
    const parsed = agentOperationDtoSchema.safeParse(item.event.payload['operation'])
    if (!parsed.success) continue
    const current = byId.get(parsed.data.id)
    if (current !== undefined && current.revision >= parsed.data.revision) continue
    byId.set(parsed.data.id, parsed.data)
  }
  return [...byId.values()]
}

function reasoningTexts(events: readonly AgentRunStreamItem[]): Map<number, string> {
  const texts = new Map<number, string>()
  for (const item of events) {
    if (item.kind !== 'live' || item.event.kind !== 'reasoning.delta') continue
    if (!isRecord(item.event.payload)) continue
    const stepIndex = item.event.payload['stepIndex']
    const text = item.event.payload['text']
    if (typeof stepIndex !== 'number' || typeof text !== 'string') continue
    texts.set(stepIndex, `${texts.get(stepIndex) ?? ''}${text}`)
  }
  return texts
}

function rowIcon(operation: AgentOperationDto): RunViewIcon {
  if (operation.kind === 'think') return 'lightbulb'
  if (operation.kind === 'read') {
    return operation.content.some((block) => block.type === 'image') ? 'image' : 'eye'
  }
  if (operation.kind === 'execute') {
    return operation.content.some((block) => block.type === 'terminal') ? 'terminal' : 'file-code'
  }
  if (operation.kind === 'delegate') return 'workflow'
  if (operation.kind === 'search') return 'search'
  if (operation.kind === 'edit') return 'pencil'
  return 'wrench'
}

function disclosureOf(block: AgentOperationContentDto): RunViewBody | null {
  if (block.type === 'text') return { kind: 'text', text: block.text }
  if (block.type === 'terminal') {
    const text = block.output === null ? block.command : `${block.command}\n${block.output}`
    return text.length === 0 ? null : { kind: 'terminal', text }
  }
  if (block.type === 'code') {
    if (!block.showSource || block.text === null) return null
    return {
      kind: 'code',
      text: block.text,
      ...(block.language === null ? {} : { language: block.language })
    }
  }
  if (block.type === 'diff') {
    return { kind: 'diff', text: block.newText }
  }
  return null
}

function operationStatus(operation: AgentOperationDto): RunViewRow['status'] {
  if (operation.status === 'completed') return 'settled'
  if (operation.status === 'failed') return 'failed'
  if (operation.status === 'cancelled') return 'cancelled'
  if (operation.status === 'pending' || operation.status === 'streaming-input') return 'pending'
  return 'running'
}

const CJK_TEXT = /[\u3400-\u9fff]/

/** 操作类型对应的中文动作；脚本与命令由内容块进一步区分。 */
function operationAction(operation: AgentOperationDto): string {
  if (operation.kind === 'execute') {
    if (operation.content.some((block) => block.type === 'terminal')) return '运行命令'
    if (operation.content.some((block) => block.type === 'code')) return '执行脚本'
    return '执行'
  }
  switch (operation.kind) {
    case 'read':
      return '查看'
    case 'edit':
      return '修改'
    case 'delete':
      return '删除'
    case 'move':
      return '移动'
    case 'search':
      return '搜索'
    case 'think':
      return '思考'
    case 'fetch':
      return '获取'
    case 'delegate':
      return '任务'
    default:
      return '工具'
  }
}

/**
 * 旧运行以原始 id 或英文 slug 保存标题；渲染时补上中文动作并保留原名。
 * 已经包含中文的标题原样展示，避免重复加动作。
 */
function operationDisplayTitle(operation: AgentOperationDto): string {
  const title = operation.title.trim()
  if (title.length === 0) return operationAction(operation)
  if (CJK_TEXT.test(title)) return title
  return `${operationAction(operation)} · ${title}`
}

function operationRow(operation: AgentOperationDto, density: RunDensity, now: number): RunViewRow {
  const disclosure =
    density === 'compact' ? null : operation.content.map(disclosureOf).find((body) => body !== null)
  const stop = operation.endedAt ?? (operationStatus(operation) === 'running' ? now : null)
  const row: RunViewRow = {
    key: operation.id,
    label: operationDisplayTitle(operation),
    icon: rowIcon(operation),
    status: operationStatus(operation)
  }
  if (density !== 'compact' && operation.subtitle !== null) row.detail = operation.subtitle
  if (disclosure !== null && disclosure !== undefined) row.body = disclosure
  if (operation.startedAt !== null && stop !== null) row.elapsedMs = Math.max(0, stop - operation.startedAt)
  return row
}

function groupStatus(operations: readonly AgentOperationDto[]): RunViewRow['status'] {
  if (operations.some((operation) => operation.status === 'failed')) return 'failed'
  if (operations.some((operation) => operation.status === 'cancelled')) return 'cancelled'
  if (
    operations.some(
      (operation) =>
        operation.status === 'pending' ||
        operation.status === 'streaming-input' ||
        operation.status === 'running' ||
        operation.status === 'waiting-approval' ||
        operation.status === 'waiting-user'
    )
  ) {
    return 'running'
  }
  return 'settled'
}

function groupRow(group: StepGroup, density: RunDensity, terminal: boolean, now: number): RunViewRow {
  const semantic = group.operations.filter((operation) => operation.kind !== 'other')
  const visible = semantic.length > 0 ? semantic : group.operations
  const children = visible.map((operation) => operationRow(operation, density, now))
  if (group.reasoning !== null) {
    children.unshift({
      key: `reasoning:${String(group.stepIndex)}`,
      label: '思考',
      icon: 'lightbulb',
      status: group.operations.length > 0 || group.title.length > 0 ? 'settled' : 'running',
      ...(density === 'compact' ? {} : { body: { kind: 'text' as const, text: group.reasoning } })
    })
  }
  if (children.length === 1 && group.title.length === 0) return children[0] as RunViewRow
  const primaryLabel =
    group.title ||
    children.find((child) => child.icon !== 'lightbulb' && child.icon !== 'message')?.label ||
    children[0]?.label ||
    '运行操作'
  const primaryIcon =
    (group.title.length > 0
      ? children.find((child) => child.icon !== 'lightbulb' && child.icon !== 'message')?.icon
      : undefined) ??
    children[0]?.icon ??
    'wrench'
  const row: RunViewRow = {
    key: `step:${String(group.stepIndex)}`,
    label: primaryLabel,
    icon: primaryIcon,
    status: groupStatus(group.operations),
    children
  }
  row.defaultOpen = density === 'verbose' || (density === 'standard' && !terminal)
  return row
}

/** 有 canonical operation 时完全绕开旧 tool-id 推断；没有时返回 null 让 legacy projector 接续。 */
export function projectCanonicalOperations(
  events: readonly AgentRunStreamItem[],
  density: RunDensity,
  terminal: boolean,
  now: number
): AgentRunView | null {
  const operations = latestOperations(events)
  const reasoning = reasoningTexts(events)
  if (operations.length === 0 && reasoning.size === 0) return null
  const titles = assistantTitles(events)
  const groups = new Map<number, AgentOperationDto[]>()
  for (const operation of operations) {
    const group = groups.get(operation.stepIndex) ?? []
    group.push(operation)
    groups.set(operation.stepIndex, group)
  }
  const stepIndexes = new Set([...groups.keys(), ...reasoning.keys()])
  const rows = [...stepIndexes]
    .sort((left, right) => left - right)
    .map((stepIndex) =>
      groupRow(
        {
          stepIndex,
          title: titles.get(stepIndex) ?? '',
          reasoning: reasoning.get(stepIndex) ?? null,
          operations: [...(groups.get(stepIndex) ?? [])].sort(
            (left, right) => (left.startedAt ?? 0) - (right.startedAt ?? 0)
          )
        },
        density,
        terminal,
        now
      )
    )
  return { headline: rows.at(-1)?.label ?? null, rows }
}
