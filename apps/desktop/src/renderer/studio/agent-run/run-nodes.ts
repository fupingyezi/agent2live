import { sanitizeAgentContent, type AgentRunStreamItem } from '@renderer/shared'
import { normalizeRunEvents, type RunEvent, type RunNotice } from './run-events'
import type { RunPhase, ToolCategory } from './run-types'
import { toolCopy, toolResultSummary, type ToolCopy } from './tool-copy'

export type RunNodeKind =
  | 'user'
  | 'assistant'
  | 'reasoning'
  | 'tool'
  | 'stage'
  | 'child'
  | 'proposal'
  | 'notice'
  | 'error'
  | 'usage'

export interface RunNode {
  key: string
  kind: RunNodeKind
  phase: RunPhase
  title: string
  detail: string | null
  body: string | null
  startedAt: number | null
  endedAt: number | null
  category: ToolCategory | null
  retry: number
  tool: { name: string; arguments: Record<string, unknown> | null } | null
}

const RAW_TEXT_LIMIT = 20_000
const BODY_LIMIT = 800

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function summarize(value: unknown): string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'string') {
    const text = sanitizeAgentContent(value, BODY_LIMIT)
    return text.length === 0 ? null : text
  }
  try {
    return sanitizeAgentContent(JSON.stringify(value, null, 2), BODY_LIMIT)
  } catch {
    return null
  }
}

function makeNode(input: Pick<RunNode, 'key' | 'kind' | 'phase' | 'title' | 'startedAt'>): RunNode {
  return {
    ...input,
    detail: null,
    body: null,
    endedAt: null,
    category: null,
    retry: 0,
    tool: null
  }
}

function usageDetailOf(event: Extract<RunEvent, { type: 'usage' }>): string {
  const input = event.inputTokens ?? 0
  const output = event.outputTokens ?? 0
  const cachedPart =
    event.cachedInputTokens !== null && event.cachedInputTokens > 0
      ? `（缓存 ${formatTokens(event.cachedInputTokens)}）`
      : ''
  return `${formatTokens(input)} 输入${cachedPart} / ${formatTokens(output)} 输出`
}

function formatTokens(value: number): string {
  return value < 1000 ? `${String(value)} tokens` : `${(value / 1000).toFixed(1)}k tokens`
}

function childrenDetailOf(
  children: number,
  summary: Extract<RunEvent, { type: 'pipeline-stage' }>['childrenSummary']
): string | null {
  if (summary === null) return children > 0 ? `${String(children)} 个子任务` : null
  const total = summary.completed + summary.failed + summary.cancelled + summary.unknownOutcome
  if (total === 0) return null
  const parts: string[] = []
  if (summary.completed > 0) parts.push(`${String(summary.completed)} 完成`)
  if (summary.failed > 0) parts.push(`${String(summary.failed)} 失败`)
  if (summary.cancelled > 0) parts.push(`${String(summary.cancelled)} 取消`)
  if (summary.unknownOutcome > 0) parts.push(`${String(summary.unknownOutcome)} 未知`)
  return `${String(total)} 个子任务（${parts.join(' / ')}）`
}

function stepKey(step: number | null): string {
  return step === null ? `assistant:event:${String(Date.now())}` : `assistant:${String(step)}`
}

function budgetNoticeDetail(
  notice: Extract<RunNotice, { kind: 'budget-warning' | 'budget-exhausted' }>
): string | null {
  const parts: string[] = []
  if (notice.scope === 'rollout') parts.push('共享账本')
  else if (notice.scope === 'run') parts.push('单 run')
  if (notice.remainingTokens !== undefined && notice.remainingTokens !== null) {
    parts.push(`剩余 ${String(notice.remainingTokens)} tokens`)
  }
  if (notice.ledger !== undefined) {
    parts.push(
      `账本 ${String(notice.ledger.usedTokens)}/${notice.ledger.limitTokens === null ? '-' : String(notice.ledger.limitTokens)}`
    )
  }
  return parts.length === 0 ? null : parts.join(' · ')
}

function noticeCopy(event: Extract<RunEvent, { type: 'notice' }>): {
  title: string
  detail: string | null
  phase: RunPhase
} {
  switch (event.notice.kind) {
    case 'budget-warning':
      return {
        title: event.notice.reason === 'wall_time' ? '接近时间上限' : '接近用量上限',
        detail: budgetNoticeDetail(event.notice),
        phase: 'running'
      }
    case 'budget-exhausted':
      return {
        title: event.notice.reason === 'wall_time' ? '运行时长超限' : '预算耗尽',
        detail: budgetNoticeDetail(event.notice),
        phase: 'failed'
      }
    case 'context-compacted':
      return {
        title: '压缩上下文',
        detail:
          event.notice.replacedToolResults === 0
            ? null
            : `替换 ${String(event.notice.replacedToolResults)} 条工具结果`,
        phase: 'settled'
      }
    case 'context-summarized':
      return {
        title: '摘要上下文',
        detail:
          event.notice.replacedMessages === 0 ? null : `替换 ${String(event.notice.replacedMessages)} 条消息`,
        phase: 'settled'
      }
    case 'context-truncated':
      return { title: '裁剪上下文', detail: null, phase: 'settled' }
    case 'skill-loaded':
      return {
        title: event.notice.failed ? 'Skill 加载异常' : '加载 Skill',
        detail: event.notice.count === 0 ? null : `${String(event.notice.count)} 个`,
        phase: event.notice.failed ? 'failed' : 'settled'
      }
  }
}

/** 事件按稳定 key 合并为语义节点；展示文案只在这里由参数计算一次。 */
export function projectRunNodes(items: readonly AgentRunStreamItem[]): RunNode[] {
  const events = normalizeRunEvents(items)
  const order: RunNode[] = []
  const byKey = new Map<string, RunNode>()
  const assistantByStep = new Map<string, RunNode>()
  const reasoningByStep = new Map<string, RunNode>()
  const silentCalls = new Set<string>()
  let fallbackAssistant = 0
  let childSequence = 0

  const register = (node: RunNode): RunNode => {
    order.push(node)
    byKey.set(node.key, node)
    return node
  }

  const drop = (node: RunNode): void => {
    const index = order.indexOf(node)
    if (index >= 0) order.splice(index, 1)
    byKey.delete(node.key)
  }

  const assistant = (step: number | null, at: number): RunNode => {
    const key = step === null ? `assistant:event:${String(fallbackAssistant++)}` : stepKey(step)
    const existing = byKey.get(key)
    if (existing !== undefined) return existing
    const node = register(
      makeNode({ key, kind: 'assistant', phase: 'running', title: '回复', startedAt: at })
    )
    if (step !== null) assistantByStep.set(key, node)
    return node
  }

  const settleReasoning = (step: number | null, at: number): void => {
    const key = step === null ? null : `reasoning:${String(step)}`
    const node = key === null ? null : byKey.get(key)
    if (node === null || node === undefined) return
    node.phase = 'settled'
    node.endedAt = at
    if (node.body === null || node.body.length === 0) {
      drop(node)
      reasoningByStep.delete(node.key)
    }
  }

  const appendAssistant = (node: RunNode, text: string): void => {
    const current = node.body ?? ''
    node.body = (current + text).slice(0, RAW_TEXT_LIMIT)
  }

  const toolNode = (
    callId: string,
    at: number,
    name: string,
    args: Record<string, unknown> | null
  ): { node: RunNode; copy: ToolCopy } => {
    const key = `tool:${callId}`
    const existing = byKey.get(key)
    if (existing !== undefined) {
      return {
        node: existing,
        copy: toolCopy(existing.tool?.name ?? name, existing.tool?.arguments ?? args, existing.phase)
      }
    }
    const copy = toolCopy(name, args, 'running')
    const node = register(
      makeNode({
        key,
        kind: 'tool',
        phase: 'running',
        title: copy.label,
        startedAt: at
      })
    )
    node.category = copy.category
    node.tool = { name, arguments: args }
    return { node, copy }
  }

  for (const event of events) {
    switch (event.type) {
      case 'assistant-start': {
        const key = event.step === null ? null : stepKey(event.step)
        if (key !== null && (byKey.has(key) || reasoningByStep.has(key))) break
        const keyForReasoning = key ?? `reasoning:event:${String(fallbackAssistant++)}`
        const node = register(
          makeNode({
            key: keyForReasoning.replace('assistant:', 'reasoning:'),
            kind: 'reasoning',
            phase: 'running',
            title: '思考中',
            startedAt: event.at
          })
        )
        reasoningByStep.set(node.key, node)
        break
      }
      case 'assistant-delta': {
        settleReasoning(event.step, event.at)
        appendAssistant(assistant(event.step, event.at), event.text)
        break
      }
      case 'reasoning-delta': {
        const key =
          event.step === null
            ? `reasoning:event:${String(fallbackAssistant++)}`
            : `reasoning:${String(event.step)}`
        const existing = byKey.get(key)
        const node =
          existing ??
          register(
            makeNode({
              key,
              kind: 'reasoning',
              phase: 'running',
              title: '思考',
              startedAt: event.at
            })
          )
        node.body = `${node.body ?? ''}${event.text}`.slice(0, RAW_TEXT_LIMIT)
        if (event.step !== null) reasoningByStep.set(key, node)
        break
      }
      case 'assistant-complete': {
        settleReasoning(event.step, event.at)
        const key = event.step === null ? null : stepKey(event.step)
        const existing = key === null ? null : byKey.get(key)
        if (event.text.trim().length === 0) {
          if (existing !== null && existing !== undefined) {
            drop(existing)
            if (key !== null) assistantByStep.delete(key)
          }
          break
        }
        const node = existing ?? assistant(event.step, event.at)
        node.body = event.text.slice(0, RAW_TEXT_LIMIT)
        node.phase = 'settled'
        node.endedAt = event.at
        break
      }
      case 'assistant-rejected': {
        const latest = [...assistantByStep.values()].at(-1)
        if (latest === undefined) break
        latest.retry += 1
        latest.detail =
          event.attempt === null ? '契约不符，正在重试' : `契约不符，第 ${String(event.attempt)} 次重试`
        break
      }
      case 'tool-request': {
        for (const node of reasoningByStep.values()) {
          node.phase = 'settled'
          node.endedAt = node.endedAt ?? event.at
          if (node.body === null || node.body.length === 0) drop(node)
        }
        reasoningByStep.clear()
        const { copy } = toolNode(event.callId, event.at, event.name, event.arguments)
        if (copy.silent) {
          silentCalls.add(event.callId)
          const node = byKey.get(`tool:${event.callId}`)
          if (node !== undefined) drop(node)
        }
        break
      }
      case 'tool-decision': {
        const node = byKey.get(`tool:${event.callId}`)
        if (node === undefined) break
        const name = node.tool?.name ?? '工具'
        const phase: RunPhase = event.decision === 'deny' ? 'failed' : node.phase
        node.phase = phase
        node.title = toolCopy(name, node.tool?.arguments ?? null, phase).label
        if (event.decision === 'deny') {
          node.detail = '已拒绝'
          node.endedAt = event.at
        } else if (event.decision === 'require-approval') {
          node.detail = '等待许可'
        }
        break
      }
      case 'tool-start': {
        const node = byKey.get(`tool:${event.callId}`)
        if (node === undefined) break
        node.phase = 'running'
        node.startedAt = node.startedAt ?? event.at
        if (node.tool !== null) {
          node.title = toolCopy(node.tool.name, node.tool.arguments, 'running').label
        }
        break
      }
      case 'tool-result': {
        if (silentCalls.has(event.callId)) break
        const existing = byKey.get(`tool:${event.callId}`)
        const name = existing?.tool?.name ?? `工具 ${event.callId}`
        const args = existing?.tool?.arguments ?? null
        const { node } = toolNode(event.callId, event.at, name, args)
        const failed = isRecord(event.result) && event.result['ok'] === false
        node.phase = failed ? 'failed' : 'settled'
        node.endedAt = event.at
        node.title = toolCopy(name, args, node.phase).label
        node.detail = toolResultSummary(name, event.result) ?? node.detail
        break
      }
      case 'user-message':
        register(
          makeNode({
            key: `user:${String(order.length)}`,
            kind: 'user',
            phase: 'settled',
            title: event.source === 'steer' ? '补充要求' : '用户输入',
            startedAt: event.at
          })
        ).body = event.text.slice(0, RAW_TEXT_LIMIT)
        break
      case 'proposal':
        register(
          makeNode({
            key: `proposal:${String(order.length)}`,
            kind: 'proposal',
            phase: 'settled',
            title: '改动候选',
            startedAt: event.at
          })
        )
        order.at(-1)!.detail = event.schema
        order.at(-1)!.body = summarize(event.payload)
        order.at(-1)!.endedAt = event.at
        break
      case 'child-result':
        register(
          makeNode({
            key: `child:${String(childSequence++)}`,
            kind: 'child',
            phase: 'settled',
            title: '子任务结果',
            startedAt: event.at
          })
        )
        order.at(-1)!.detail = event.schema
        order.at(-1)!.body = summarize(event.payload)
        order.at(-1)!.endedAt = event.at
        break
      case 'pipeline-stage': {
        const key = `stage:${event.stageId}`
        const existing = byKey.get(key)
        const node =
          existing ??
          register(
            makeNode({
              key,
              kind: 'stage',
              phase: event.status === 'running' ? 'running' : 'settled',
              title: `阶段 · ${event.stageId}`,
              startedAt: event.at
            })
          )
        node.phase =
          event.status === 'running'
            ? 'running'
            : event.status === 'failed'
              ? 'failed'
              : event.status === 'cancelled'
                ? 'cancelled'
                : 'settled'
        const stageDetail = childrenDetailOf(event.children, event.childrenSummary)
        if (stageDetail !== null) node.detail = stageDetail
        if (node.phase !== 'running') node.endedAt = event.at
        break
      }
      case 'external-summary': {
        const status = typeof event.summary?.['status'] === 'string' ? event.summary['status'] : null
        const node = register(
          makeNode({
            key: `child:${String(childSequence++)}`,
            kind: 'child',
            phase: status === 'failed' ? 'failed' : 'settled',
            title: '外部任务结果',
            startedAt: event.at
          })
        )
        node.detail = status
        node.body = summarize(event.summary)
        node.endedAt = event.at
        break
      }
      case 'notice': {
        const copy = noticeCopy(event)
        const node = register(
          makeNode({
            key: `notice:${String(order.length)}`,
            kind: 'notice',
            phase: copy.phase,
            title: copy.title,
            startedAt: event.at
          })
        )
        node.detail = copy.detail
        if (copy.phase === 'settled' || copy.phase === 'failed') node.endedAt = event.at
        break
      }
      case 'usage': {
        if (event.inputTokens === null && event.outputTokens === null) break
        const node = register(
          makeNode({
            key: `usage:${String(order.length)}`,
            kind: 'usage',
            phase: 'settled',
            title: '用量',
            startedAt: event.at
          })
        )
        node.detail = usageDetailOf(event)
        node.endedAt = event.at
        break
      }
      case 'error': {
        for (const node of order) {
          if (node.phase === 'running' || node.phase === 'pending') {
            node.phase = 'failed'
            node.endedAt = event.at
            if (node.tool !== null) {
              node.title = toolCopy(node.tool.name, node.tool.arguments, 'failed').label
            }
          }
        }
        const node = register(
          makeNode({
            key: `error:${String(order.length)}`,
            kind: 'error',
            phase: 'failed',
            title: '运行失败',
            startedAt: event.at
          })
        )
        node.detail = event.code
        node.endedAt = event.at
        break
      }
    }
  }

  return order.map((node) => ({
    ...node,
    body: node.body === null ? null : sanitizeAgentContent(node.body, BODY_LIMIT)
  }))
}
