import type { RunNode } from './run-ledger'
import type { RunPhase, ToolCategory } from './run-types'

export interface RunGroup {
  kind: 'group'
  key: string
  members: RunNode[]
  phase: RunPhase
  counts: Partial<Record<ToolCategory, number>>
  live: boolean
}

export type RunSegment = { kind: 'node'; node: RunNode } | RunGroup

const PROCESS_KINDS = new Set<RunNode['kind']>(['tool', 'dispatch', 'reasoning', 'notice'])

function isProcessNode(node: RunNode): boolean {
  return PROCESS_KINDS.has(node.kind)
}

function groupPhase(members: readonly RunNode[]): RunPhase {
  if (members.some((member) => member.phase === 'failed')) return 'failed'
  if (members.some((member) => member.phase === 'cancelled')) return 'cancelled'
  if (members.some((member) => member.phase === 'running' || member.phase === 'pending')) return 'running'
  return 'settled'
}

function countTools(members: readonly RunNode[]): Partial<Record<ToolCategory, number>> {
  const counts: Partial<Record<ToolCategory, number>> = {}
  for (const member of members) {
    if (member.category === null) continue
    if (member.kind !== 'tool' && member.kind !== 'dispatch') continue
    counts[member.category] = (counts[member.category] ?? 0) + 1
  }
  return counts
}

/** 连续过程节点形成过程组；其他节点都是可读边界。 */
export function groupRunNodes(nodes: readonly RunNode[]): RunSegment[] {
  const segments: RunSegment[] = []
  let members: RunNode[] = []

  const flush = (): void => {
    if (members.length === 0) return
    const current = members
    members = []
    const phase = groupPhase(current)
    segments.push({
      kind: 'group',
      key: `group:${current[0]?.key ?? String(segments.length)}`,
      members: current,
      phase,
      counts: countTools(current),
      live: phase === 'running' || phase === 'pending'
    })
  }

  for (const node of nodes) {
    if (isProcessNode(node)) {
      members.push(node)
      continue
    }
    flush()
    segments.push({ kind: 'node', node })
  }
  flush()
  return segments
}
