import type { FastifyInstance } from 'fastify'
import {
  AGENT_AUDIT_RUN_DEFAULT_LIMIT,
  AGENT_AUDIT_RUN_MAX_LIMIT,
  AGENT_RUN_STATUSES,
  agentAuditRunListSchema,
  agentRunMonitorSnapshotSchema,
  agentRunReplayBundleSchema,
  agentSessionReplayBundleSchema,
  isId,
  type AgentRunStatus
} from '@agent2live/contracts'
import { AppError } from '../../platform/errors'
import type { AgentObservability } from './observability'

export interface AgentAuditRouteDeps {
  observability: AgentObservability
}

function isRunStatus(value: string): value is AgentRunStatus {
  return (AGENT_RUN_STATUSES as readonly string[]).includes(value)
}

function parseLimit(value: unknown): number {
  if (typeof value !== 'string' || value.trim() === '') return AGENT_AUDIT_RUN_DEFAULT_LIMIT
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 1) return AGENT_AUDIT_RUN_DEFAULT_LIMIT
  return Math.min(AGENT_AUDIT_RUN_MAX_LIMIT, parsed)
}

/** 审计端点只读且仅在调试台启用时注册；返回体全部经过 contracts schema 校验。 */
export function registerAgentAuditRoutes(app: FastifyInstance, deps: AgentAuditRouteDeps): void {
  app.get('/api/v1/agent-audit/runs', async (request) => {
    const query = request.query as Record<string, unknown>
    const status = typeof query.status === 'string' ? query.status : ''
    if (status !== '' && !isRunStatus(status)) {
      throw new AppError('REQUEST_INVALID', { reason: 'unknown run status' })
    }
    const sessionId =
      typeof query.sessionId === 'string' && query.sessionId !== '' ? query.sessionId : undefined
    const items = await deps.observability.listRuns({
      limit: parseLimit(query.limit),
      ...(status === '' ? {} : { status }),
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(query.rootsOnly === 'true' ? { rootsOnly: true } : {})
    })
    return agentAuditRunListSchema.parse({ items })
  })

  app.get('/api/v1/agent-audit/runs/:id/monitor', async (request) => {
    const runId = (request.params as { id: string }).id
    const snapshot = await deps.observability.runMonitor(runId)
    if (!snapshot) throw new AppError('AGENT_RUN_NOT_FOUND')
    return agentRunMonitorSnapshotSchema.parse(snapshot)
  })

  app.get('/api/v1/agent-audit/runs/:id/replay', async (request) => {
    const runId = (request.params as { id: string }).id
    const bundle = await deps.observability.runReplay(runId)
    if (!bundle) throw new AppError('AGENT_RUN_NOT_FOUND')
    return agentRunReplayBundleSchema.parse(bundle)
  })

  app.get('/api/v1/agent-audit/sessions/:id/replay', async (request) => {
    const sessionId = (request.params as { id: string }).id
    if (!isId('agentSession', sessionId)) throw new AppError('AGENT_SESSION_NOT_FOUND')
    const bundle = await deps.observability.sessionReplay(sessionId)
    if (!bundle) throw new AppError('AGENT_SESSION_NOT_FOUND', { sessionId })
    return agentSessionReplayBundleSchema.parse(bundle)
  })
}
