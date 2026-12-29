import type { AgentRunStreamItem } from '@studio/api'
import { projectCanonicalOperations } from './operation-projector'
import { projectRunNodes, type RunNode } from './run-nodes'
import { groupRunNodes, type RunGroup, type RunSegment } from './run-timeline'
import type { RunPhase, ToolCategory } from './run-types'
import { TOOL_CATEGORY_LABELS } from './tool-copy'

export type RunDensity = 'compact' | 'standard' | 'verbose'

export type RunViewIcon =
  | 'lightbulb'
  | 'message'
  | 'wrench'
  | 'terminal'
  | 'file-code'
  | 'image'
  | 'eye'
  | 'sparkles'
  | 'workflow'
  | 'list-tree'
  | 'search'
  | 'pencil'

export type RunViewBody =
  | { kind: 'text'; text: string }
  | { kind: 'terminal'; text: string }
  | { kind: 'code'; text: string; language?: string }
  | { kind: 'diff'; text: string }
  | { kind: 'asset'; assetId: string; image: boolean; filename: string }

export interface RunViewRow {
  key: string
  label: string
  icon?: RunViewIcon
  detail?: string
  body?: RunViewBody
  bodies?: readonly RunViewBody[]
  status: RunPhase
  elapsedMs?: number
  defaultOpen?: boolean
  children?: readonly RunViewRow[]
}

export interface AgentRunView {
  headline: string | null
  rows: RunViewRow[]
}

export interface BuildAgentRunViewInput {
  events: readonly AgentRunStreamItem[]
  density: RunDensity
  terminal: boolean
  now: number
}

function countLabel(counts: Partial<Record<ToolCategory, number>>): string {
  return Object.entries(counts)
    .filter((entry): entry is [ToolCategory, number] => typeof entry[1] === 'number')
    .sort((left, right) => right[1] - left[1])
    .slice(0, 3)
    .map(([category, count]) => `${TOOL_CATEGORY_LABELS[category]} ${String(count)}`)
    .join(' · ')
}

function elapsedOf(node: RunNode, now: number): number | undefined {
  if (node.startedAt === null) return undefined
  const endedAt = node.endedAt ?? (node.phase === 'running' || node.phase === 'pending' ? now : null)
  return endedAt === null ? undefined : Math.max(0, endedAt - node.startedAt)
}

function nodeRow(node: RunNode, density: RunDensity, now: number): RunViewRow | null {
  if (node.kind === 'assistant' || node.kind === 'user') return null
  if (node.kind === 'usage' && (density === 'compact' || node.detail === null)) return null
  const row: RunViewRow = { key: node.key, label: node.title, status: node.phase }
  row.icon =
    node.kind === 'reasoning'
      ? 'lightbulb'
      : node.kind === 'stage'
        ? 'workflow'
        : node.kind === 'notice'
          ? 'sparkles'
          : 'wrench'
  const elapsed = elapsedOf(node, now)
  if (elapsed !== undefined) row.elapsedMs = elapsed
  if (density !== 'compact' && node.detail !== null) row.detail = node.detail
  if (density !== 'compact' && node.body !== null) row.body = { kind: 'text', text: node.body }
  return row
}

function liveMember(group: RunGroup): RunNode | null {
  for (let index = group.members.length - 1; index >= 0; index -= 1) {
    const member = group.members[index]
    if (member !== undefined && (member.phase === 'running' || member.phase === 'pending')) return member
  }
  return null
}

function groupRow(group: RunGroup, density: RunDensity, terminal: boolean, now: number): RunViewRow | null {
  const children: RunViewRow[] = []
  for (const member of group.members) {
    const row = nodeRow(member, density, now)
    if (row !== null) children.push(row)
  }
  if (children.length === 0) return null
  if (children.length === 1) return children[0] as RunViewRow

  const active = liveMember(group)
  const counted = countLabel(group.counts)
  const startedAt = group.members.find((member) => member.startedAt !== null)?.startedAt ?? null
  let endedAt: number | null = null
  for (const member of group.members) {
    if (member.endedAt !== null) endedAt = member.endedAt
  }
  const row: RunViewRow = {
    key: group.key,
    label: active?.title ?? `运行了 ${String(children.length)} 步`,
    icon: 'list-tree',
    status: group.phase,
    children
  }
  if (density !== 'compact' && counted.length > 0) row.detail = counted
  if (startedAt !== null) {
    const stop = endedAt ?? (group.live ? now : null)
    if (stop !== null) row.elapsedMs = Math.max(0, stop - startedAt)
  }
  row.defaultOpen = density === 'verbose' || (density === 'standard' && group.live && !terminal)
  return row
}

function headlineOf(segments: readonly RunSegment[]): string | null {
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const segment = segments[index]
    if (segment === undefined) continue
    if (segment.kind === 'group') {
      const active = liveMember(segment)
      return active?.title ?? `运行了 ${String(segment.members.length)} 步`
    }
    if (segment.node.kind === 'error') return '运行失败'
    if (segment.node.kind === 'stage') return segment.node.title
  }
  return null
}

/** 事件一次投影为通用可读行；这里不依赖任何具体 UI 组件。 */
export function buildAgentRunView(input: BuildAgentRunViewInput): AgentRunView {
  const canonical = projectCanonicalOperations(input.events, input.density, input.terminal, input.now)
  if (canonical !== null) return canonical
  const nodes = projectRunNodes(input.events)
  const segments = groupRunNodes(nodes)
  const rows: RunViewRow[] = []
  for (const segment of segments) {
    const row =
      segment.kind === 'group'
        ? groupRow(segment, input.density, input.terminal, input.now)
        : nodeRow(segment.node, input.density, input.now)
    if (row !== null) rows.push(row)
  }
  return { headline: headlineOf(segments), rows }
}
