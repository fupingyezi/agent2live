import { AGENT_MONITOR_RECENT_LIMIT } from '@agent2live/contracts'
import type { AgentRunMonitorSnapshot, AgentRunReplayBundle } from '@agent2live/contracts'
import type { RunProjection } from './project'
import { buildAuditReport, detectAnomalies, summarizeGuardrails, summarizeTools } from './report'

/** 监控快照只保留最近的动作条目，避免长 run 的实时刷新携带完整事件历史。 */
export function buildRunMonitor(projection: RunProjection): AgentRunMonitorSnapshot {
  return {
    run: projection.summary,
    budget: projection.finalBudget,
    guardrails: summarizeGuardrails(projection.actionLog, projection.input.approvals),
    tools: summarizeTools(projection.actionLog),
    anomalies: detectAnomalies(projection),
    recent: projection.actionLog.slice(-AGENT_MONITOR_RECENT_LIMIT),
    lastSeq: projection.lastSeq
  }
}

export function buildRunReplayBundle(projection: RunProjection): AgentRunReplayBundle {
  return {
    run: projection.summary,
    integrity: projection.integrity,
    actionLog: projection.actionLog,
    timeline: projection.timeline,
    report: buildAuditReport(projection)
  }
}
