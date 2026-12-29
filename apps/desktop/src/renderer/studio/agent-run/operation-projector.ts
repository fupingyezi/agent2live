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
  if (operation.kind === 'search') return 'search'
  if (operation.kind === 'edit') return 'pencil'
  return 'wrench'
}

function assetDisclosure(block: Extract<AgentOperationContentDto, { type: 'image' | 'file' }>): RunViewBody {
  const filename = block.filename ?? (block.type === 'image' ? '图片' : '文件')
  return block.assetId === null
    ? { kind: 'text', text: filename }
    : { kind: 'asset', assetId: block.assetId, image: block.type === 'image', filename }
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
    return { kind: 'diff', text: [block.oldText, block.newText].filter((text) => text !== null).join('\n') }
  }
  if (block.type === 'image' || block.type === 'file') return assetDisclosure(block)
  return null
}

function operationStatus(operation: AgentOperationDto): RunViewRow['status'] {
  if (operation.status === 'completed') return 'settled'
  if (operation.status === 'failed') return 'failed'
  if (operation.status === 'cancelled') return 'cancelled'
  if (['pending', 'streaming-input', 'waiting-approval', 'waiting-user'].includes(operation.status))
    return 'pending'
  return 'running'
}

const FALLBACK_OPERATION_TITLE = '运行操作'

function operationRow(operation: AgentOperationDto, density: RunDensity, now: number): RunViewRow {
  const disclosure =
    density === 'compact'
      ? []
      : operation.content.map(disclosureOf).filter((body): body is RunViewBody => body !== null)
  const stop = operation.endedAt ?? (operationStatus(operation) === 'running' ? now : null)
  const title = operation.title.trim() || FALLBACK_OPERATION_TITLE
  const waiting =
    operation.status === 'waiting-approval'
      ? '等待审批'
      : operation.status === 'waiting-user'
        ? '等待回答'
        : null
  const row: RunViewRow = {
    key: operation.id,
    label: waiting ? `${title} · ${waiting}` : title,
    icon: rowIcon(operation),
    status: operationStatus(operation)
  }
  if (density !== 'compact' && operation.subtitle !== null) row.detail = operation.subtitle
  if (disclosure.length === 1) row.body = disclosure[0]!
  if (disclosure.length > 1) row.bodies = disclosure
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

function visibleOperations(operations: AgentOperationDto[]): AgentOperationDto[] {
  const semantic = operations.filter((operation) => operation.kind !== 'other')
  return semantic.length > 0
    ? operations.filter(
        (operation) =>
          operation.kind !== 'other' ||
          ['failed', 'cancelled', 'waiting-approval', 'waiting-user'].includes(operation.status)
      )
    : operations
}

function groupRow(group: StepGroup, density: RunDensity, terminal: boolean, now: number): RunViewRow {
  const visible = visibleOperations(group.operations)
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

/**
 * 标准 operation 是当前运行的事件表示，标题由写入端固化、读取端原样展示；
 * 没有 operation 与流式推理事件时返回 null，交给旧 tool 事件投影接续。
 */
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
