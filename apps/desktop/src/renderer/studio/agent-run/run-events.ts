import type { AgentRunStreamItem } from '@studio/api'

export interface RunBudgetLedger {
  usedTokens: number
  limitTokens: number | null
}

export type RunNotice =
  | {
      kind: 'budget-warning'
      reason: string | null
      remainingTokens?: number | null
      scope?: 'run' | 'rollout'
      ledger?: RunBudgetLedger
    }
  | {
      kind: 'budget-exhausted'
      reason: string | null
      remainingTokens?: number | null
      scope?: 'run' | 'rollout'
      ledger?: RunBudgetLedger
    }
  | { kind: 'context-compacted'; replacedToolResults: number }
  | { kind: 'context-summarized'; replacedMessages: number }
  | { kind: 'context-truncated' }
  | { kind: 'skill-loaded'; count: number; failed: boolean }

interface RunEventBase {
  at: number
}

export type RunEvent =
  | (RunEventBase & { type: 'assistant-start'; step: number | null })
  | (RunEventBase & { type: 'reasoning-delta'; step: number | null; text: string })
  | (RunEventBase & { type: 'assistant-delta'; step: number | null; text: string })
  | (RunEventBase & { type: 'assistant-complete'; step: number | null; text: string })
  | (RunEventBase & { type: 'assistant-rejected'; attempt: number | null })
  | (RunEventBase & { type: 'user-message'; source: 'input' | 'steer'; text: string })
  | (RunEventBase & {
      type: 'tool-request'
      callId: string
      name: string
      arguments: Record<string, unknown> | null
      rawArguments: string | null
    })
  | (RunEventBase & {
      type: 'tool-decision'
      callId: string
      decision: 'allow' | 'require-approval' | 'deny'
    })
  | (RunEventBase & { type: 'tool-start'; callId: string })
  | (RunEventBase & { type: 'tool-result'; callId: string; result: unknown })
  | (RunEventBase & { type: 'proposal'; schema: string; payload: unknown })
  | (RunEventBase & { type: 'child-result'; schema: string; payload: unknown })
  | (RunEventBase & {
      type: 'pipeline-stage'
      stageId: string
      status: 'running' | 'completed' | 'failed' | 'cancelled'
      children: number
      childrenSummary: {
        completed: number
        failed: number
        cancelled: number
        unknownOutcome: number
      } | null
    })
  | (RunEventBase & { type: 'external-summary'; summary: Record<string, unknown> | null })
  | (RunEventBase & { type: 'notice'; notice: RunNotice })
  | (RunEventBase & {
      type: 'usage'
      inputTokens: number | null
      outputTokens: number | null
      cachedInputTokens: number | null
      estimatedInputTokens: number | null
    })
  | (RunEventBase & { type: 'error'; code: string })

/** 预算事件归一为提醒、耗尽或历史收尾三种 notice。 */
function budgetLedgerOf(value: unknown): RunBudgetLedger | undefined {
  if (!isRecord(value)) return undefined
  const usedTokens = value['usedTokens']
  const limitTokens = value['limitTokens']
  if (typeof usedTokens !== 'number' || !Number.isFinite(usedTokens)) return undefined
  if (limitTokens !== null && (typeof limitTokens !== 'number' || !Number.isFinite(limitTokens))) {
    return undefined
  }
  return { usedTokens, limitTokens }
}

function childrenSummaryOf(value: unknown): {
  completed: number
  failed: number
  cancelled: number
  unknownOutcome: number
} | null {
  if (!isRecord(value)) return null
  const count = (key: string): number | null => {
    const entry = value[key]
    return typeof entry === 'number' && Number.isSafeInteger(entry) && entry >= 0 ? entry : null
  }
  const completed = count('completed')
  const failed = count('failed')
  const cancelled = count('cancelled')
  const unknownOutcome = count('unknownOutcome')
  if (completed === null || failed === null || cancelled === null || unknownOutcome === null) {
    return null
  }
  return { completed, failed, cancelled, unknownOutcome }
}

function budgetEventNoticeOf(
  kind: 'budget.warning' | 'budget.exhausted',
  payload: Record<string, unknown> | null
): RunNotice {
  const scopeValue = payload?.['scope']
  const scope: 'run' | 'rollout' | undefined =
    scopeValue === 'run' || scopeValue === 'rollout' ? scopeValue : undefined
  const ledger = budgetLedgerOf(payload?.['ledger'])
  const remainingTokens = numberOrNull(payload?.['remainingTokens'])
  const detail = {
    reason: textOf(payload?.['reason']),
    ...(remainingTokens === null ? {} : { remainingTokens }),
    ...(scope === undefined ? {} : { scope }),
    ...(ledger === undefined ? {} : { ledger })
  }
  return kind === 'budget.warning'
    ? { kind: 'budget-warning', ...detail }
    : { kind: 'budget-exhausted', ...detail }
}

/** 旧事件没有聚合字段时按 children 推导，新旧事件投影出同一份状态与数量。 */
function stageChildrenSummaryOf(payload: Record<string, unknown>): {
  completed: number
  failed: number
  cancelled: number
  unknownOutcome: number
} | null {
  const recorded = childrenSummaryOf(payload['childrenSummary'])
  if (recorded !== null) return recorded
  const children = payload['children']
  if (!Array.isArray(children)) return null
  const summary = { completed: 0, failed: 0, cancelled: 0, unknownOutcome: 0 }
  for (const child of children) {
    const status = isRecord(child) ? child['status'] : null
    if (status === 'completed') summary.completed += 1
    else if (status === 'failed') summary.failed += 1
    else if (status === 'cancelled') summary.cancelled += 1
    else summary.unknownOutcome += 1
  }
  return summary
}

function pipelineStageEventOf(
  kind: 'pipeline.stage.started' | 'pipeline.stage.completed',
  payload: Record<string, unknown> | null,
  at: number
): RunEvent | null {
  const stageId = textOf(payload?.['stageId'])
  if (stageId === null) return null
  if (kind === 'pipeline.stage.started') {
    return {
      type: 'pipeline-stage',
      stageId,
      status: 'running',
      children: 0,
      childrenSummary: null,
      at
    }
  }
  const status = payload?.['status']
  if (status !== 'completed' && status !== 'failed' && status !== 'cancelled') return null
  return {
    type: 'pipeline-stage',
    stageId,
    status,
    children: Array.isArray(payload?.['children']) ? payload['children'].length : 0,
    childrenSummary: payload === null ? null : stageChildrenSummaryOf(payload),
    at
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value : null
}

function stepOf(payload: Record<string, unknown> | null): number | null {
  const value = payload?.['stepIndex']
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function parseArguments(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'string' || value.length === 0) return null
  try {
    const parsed: unknown = JSON.parse(value)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function contextCompactionNoticeOf(
  kind: 'context.compacted' | 'context.summarized',
  payload: Record<string, unknown> | null,
  at: number
): RunEvent {
  if (kind === 'context.compacted') {
    return {
      type: 'notice',
      notice: {
        kind: 'context-compacted',
        replacedToolResults: Array.isArray(payload?.['replacedCallIds'])
          ? payload['replacedCallIds'].length
          : 0
      },
      at
    }
  }
  return {
    type: 'notice',
    notice: {
      kind: 'context-summarized',
      replacedMessages: Array.isArray(payload?.['replaced']) ? payload['replaced'].length : 0
    },
    at
  }
}

/** 原始 chunk 在进入节点账本前先归一为数量有限的语义事件。 */
export function normalizeRunEvents(items: readonly AgentRunStreamItem[]): RunEvent[] {
  const events: RunEvent[] = []
  for (const item of items) {
    if (item.kind === 'finished') continue
    const payload = isRecord(item.event.payload) ? item.event.payload : null
    const at = item.event.emittedAt
    switch (item.event.kind) {
      case 'status':
        if (payload?.['phase'] === 'thinking') {
          events.push({ type: 'assistant-start', step: stepOf(payload), at })
        }
        break
      case 'message.delta': {
        const text = typeof payload?.['text'] === 'string' ? payload['text'] : ''
        if (text.length > 0) {
          events.push({ type: 'assistant-delta', step: stepOf(payload), text, at })
        }
        break
      }
      case 'reasoning.delta': {
        const text = typeof payload?.['text'] === 'string' ? payload['text'] : ''
        if (text.length > 0) {
          events.push({ type: 'reasoning-delta', step: stepOf(payload), text, at })
        }
        break
      }
      case 'assistant.message':
        events.push({
          type: 'assistant-complete',
          step: stepOf(payload),
          text: typeof payload?.['text'] === 'string' ? payload['text'] : '',
          at
        })
        break
      case 'output.rejected':
        events.push({ type: 'assistant-rejected', attempt: numberOrNull(payload?.['attempt']), at })
        break
      case 'tool.call.requested': {
        const call = payload?.['call']
        if (!isRecord(call)) break
        const callId = textOf(call['id'])
        if (callId === null) break
        const rawArguments = typeof call['argumentsJson'] === 'string' ? call['argumentsJson'] : null
        events.push({
          type: 'tool-request',
          callId,
          name: textOf(call['name']) ?? '工具',
          arguments: parseArguments(rawArguments),
          rawArguments,
          at
        })
        break
      }
      case 'tool.call.decided': {
        const callId = textOf(payload?.['callId'])
        const outcome = payload?.['outcome']
        if (
          callId === null ||
          (outcome !== 'allow' && outcome !== 'require_approval' && outcome !== 'deny')
        ) {
          break
        }
        events.push({
          type: 'tool-decision',
          callId,
          decision: outcome === 'require_approval' ? 'require-approval' : outcome,
          at
        })
        break
      }
      case 'tool.call.started': {
        const callId = textOf(payload?.['callId'])
        if (callId !== null) events.push({ type: 'tool-start', callId, at })
        break
      }
      case 'tool.result': {
        const callId = textOf(payload?.['callId'])
        if (callId !== null) events.push({ type: 'tool-result', callId, result: payload?.['result'], at })
        break
      }
      case 'user.message': {
        const message = payload?.['message']
        const source = payload?.['source']
        if (!isRecord(message) || (source !== 'input' && source !== 'steer')) break
        if (payload?.['contextOnly'] === true) break
        const text = textOf(message['text'])
        if (text !== null) events.push({ type: 'user-message', source, text, at })
        break
      }
      case 'proposal':
        events.push({
          type: 'proposal',
          schema: textOf(payload?.['proposalSchema']) ?? 'proposal',
          payload: payload?.['payload'],
          at
        })
        break
      case 'pipeline.stage.started':
      case 'pipeline.stage.completed': {
        const stageEvent = pipelineStageEventOf(item.event.kind, payload, at)
        if (stageEvent !== null) events.push(stageEvent)
        break
      }
      case 'child.result':
        events.push({
          type: 'child-result',
          schema: textOf(payload?.['resultSchema']) ?? 'child',
          payload: payload?.['payload'],
          at
        })
        break
      case 'child.settled':
        // 子任务结算消息由会话消息 fold 投影展示，运行轨迹不重复生成节点。
        break
      case 'external_agent.summary':
        events.push({
          type: 'external-summary',
          summary: isRecord(payload?.['summary']) ? payload['summary'] : null,
          at
        })
        break
      case 'usage': {
        const usage = payload?.['usage']
        if (!isRecord(usage)) break
        events.push({
          type: 'usage',
          inputTokens: numberOrNull(usage['inputTokens']),
          outputTokens: numberOrNull(usage['outputTokens']),
          cachedInputTokens: numberOrNull(usage['cachedInputTokens']),
          estimatedInputTokens: numberOrNull(payload?.['estimatedInputTokens']),
          at
        })
        break
      }
      case 'budget.warning':
      case 'budget.exhausted':
        events.push({ type: 'notice', notice: budgetEventNoticeOf(item.event.kind, payload), at })
        break
      case 'context.compacted':
      case 'context.summarized':
        events.push(contextCompactionNoticeOf(item.event.kind, payload, at))
        break
      case 'context.truncated':
        events.push({ type: 'notice', notice: { kind: 'context-truncated' }, at })
        break
      case 'skill.loaded':
        events.push({
          type: 'notice',
          notice: {
            kind: 'skill-loaded',
            count: Array.isArray(payload?.['skills']) ? payload['skills'].length : 0,
            failed: Array.isArray(payload?.['rejected']) && payload['rejected'].length > 0
          },
          at
        })
        break
      case 'error':
        events.push({ type: 'error', code: textOf(payload?.['code']) ?? 'AGENT_FAILED', at })
        break
      default:
        break
    }
  }
  return events
}
