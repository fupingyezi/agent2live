import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import {
  AGENT_SESSION_RUN_LIMIT,
  CHILD_RUN_LIMIT,
  agentDefinitionDebugListSchema,
  agentApprovalDecisionSchema,
  agentAskUserAnswerSchema,
  agentInjectContextInputSchema,
  agentSteerInputSchema,
  createAgentRunRequestSchema,
  createAgentSessionInputSchema,
  getErrorDefinition,
  isId,
  isTerminalRunStatus,
  patchAgentSessionInputSchema,
  type AgentApprovalDto,
  type AgentDefinitionDebugDto,
  type AgentRunDto,
  type AgentRunStatus,
  type AgentSessionDto
} from '@agent2live/contracts'
import {
  AgentRuntimeError,
  type AgentHarness,
  type AgentRunRecord,
  type AgentStreamItem,
  type PendingApproval
} from '@agent2live/agent-runtime'
import { type SandboxBackend } from '../sandbox/backend'
import { AppError } from '../../platform/errors'
import { ifMatchHeader, parseIfMatch } from '../../platform/http/conditional'
import { parseAfterCursor } from '../../platform/http/cursor'
import { corsHeadersFor } from '../../platform/http/origin'
import type { AgentStore } from './store'
import { requireIdempotencyKey } from '../../platform/routes/helpers'

export interface AgentRunRouteDeps {
  harness: AgentHarness
  sandbox: SandboxBackend
  store: AgentStore
  listAgentDefinitions: () => AgentDefinitionDebugDto[]
  /** 内部调试控制台显式启用时才暴露工作台定义目录。 */
  exposeDefinitionDebug?: boolean
  onRunCreated?: (run: AgentRunRecord) => void
}

/** 运行时错误只保留错误码：ProblemDetails 的 details schema 未开放内部诊断字段。 */
async function callHarness<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (error instanceof AgentRuntimeError) {
      const definition = getErrorDefinition(error.code)
      const details = definition.detailsSchema.safeParse(error.details)
      throw new AppError(error.code, details.success ? details.data : {})
    }
    throw error
  }
}

function runIdOf(request: FastifyRequest): string {
  return (request.params as { id: string }).id
}

function approvalIdOf(request: FastifyRequest): string {
  return (request.params as { id: string }).id
}

function ifMatch(request: FastifyRequest): number {
  return parseIfMatch(ifMatchHeader(request))
}

/**
 * 只投影对外契约字段；上下文快照与 provider 选择属于运行内部状态。
 * 层级与会话字段始终下发：根 run 的 parentRunId 为 null、depth 为 0，
 * 调用方无需按端点区分；causedByRunId 仅表达重试因果。
 */
function toRunDto(run: AgentRunRecord): AgentRunDto {
  return {
    id: run.id,
    definitionId: run.definitionId,
    definitionVersion: run.definitionVersion,
    scope: run.scope,
    status: run.status,
    inputHash: run.inputHash,
    output: run.output,
    errorCode: run.errorCode,
    createdAt: run.createdAt,
    finishedAt: run.finishedAt,
    sessionId: run.sessionId,
    causedByRunId: run.causedByRunId,
    parentRunId: run.parentRunId,
    depth: run.depth
  }
}

/** 审批只投影进度字段；调用记录与绑定 hash 属于服务端验证材料。 */
function toApprovalDto(approval: PendingApproval): AgentApprovalDto {
  return {
    id: approval.id,
    runId: approval.runId,
    toolId: approval.toolId,
    status: approval.status,
    ...(approval.reviewKind ? { surface: 'review' as const, reviewKind: approval.reviewKind } : {}),
    createdAt: approval.createdAt,
    resolvedAt: approval.resolvedAt
  }
}

function parseAfter(request: FastifyRequest): number {
  const query = (request.query as { after?: string } | undefined)?.after
  const header = request.headers['last-event-id']
  // 查询参数优先：显式跳转应覆盖浏览器自动重连携带的游标。
  const raw = query ?? (Array.isArray(header) ? header[0] : header) ?? '0'
  return parseAfterCursor(raw)
}

// Durable frames carry their sequence as the SSE id so `after`/Last-Event-ID can resume;
// live frames are display-only and must not advance a replay cursor.
function frameOf(item: Exclude<AgentStreamItem, { kind: 'status' }>): string {
  if (item.kind === 'durable') {
    const data = JSON.stringify(item.event)
    return `id: ${item.event.seq}\nevent: ${item.event.kind}\ndata: ${data}\n\n`
  }
  return `event: ${item.event.kind}\ndata: ${JSON.stringify(item.event)}\n\n`
}

function terminalFrame(runId: string, status: AgentRunStatus): string {
  return `event: agent.run.finished\ndata: ${JSON.stringify({ runId, status })}\n\n`
}

function openAgentEventStream(input: {
  request: FastifyRequest
  reply: FastifyReply
  harness: AgentHarness
  runId: string
  after: number
}): void {
  const { request, reply, harness, runId, after } = input
  reply.hijack()
  const raw = reply.raw
  raw.writeHead(200, {
    ...corsHeadersFor(request.headers.origin),
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-store',
    'x-request-id': request.id,
    'x-trace-id': request.traceId,
    connection: 'keep-alive',
    'x-accel-buffering': 'no'
  })
  raw.write(': connected\n\n')

  let closed = false
  // 每个连接持有自己的取消信号：查看者断开时只结束订阅，不中断运行本身。
  const controller = new AbortController()
  const heartbeat = setInterval(() => {
    if (!closed) raw.write(': ping\n\n')
  }, 15_000)
  heartbeat.unref()
  const close = (): void => {
    if (closed) return
    closed = true
    controller.abort()
    clearInterval(heartbeat)
    raw.end()
  }
  request.raw.on('close', close)
  request.raw.on('error', close)

  void (async () => {
    try {
      for await (const item of harness.subscribe(runId, after, controller.signal)) {
        if (closed) break
        if (item.kind === 'status') {
          raw.write(terminalFrame(runId, item.status))
          break
        }
        raw.write(frameOf(item))
      }
    } catch {
      // 已劫持的响应无法再改写状态码；订阅失败只结束数据流。
    } finally {
      close()
    }
  })()
}

export function registerAgentRunRoutes(app: FastifyInstance, deps: AgentRunRouteDeps): void {
  // 只读能力探测：不可用时返回原因，调用方据此禁用一次性脚本入口。
  app.get('/api/v1/agent-runtime/capabilities', async () => {
    const availability = await deps.sandbox.availability()
    return {
      sandbox: {
        available: availability.available,
        backend: availability.backend,
        profileVersion: availability.profileVersion,
        runtimeVersion: availability.runtimeVersion ?? null,
        reason: availability.reason ?? null
      }
    }
  })

  if (deps.exposeDefinitionDebug === true) {
    app.get('/api/v1/agent-definitions', async () =>
      agentDefinitionDebugListSchema.parse({
        items: deps.listAgentDefinitions()
      })
    )
  }

  app.post('/api/v1/agent-runs', async (request, reply) => {
    const input = createAgentRunRequestSchema.parse(request.body ?? {})
    const { sessionId, causedByRunId, ...baseInput } = input
    const run = await callHarness(() =>
      deps.harness.createRun({
        ...baseInput,
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(causedByRunId === undefined ? {} : { causedByRunId })
      })
    )
    deps.onRunCreated?.(run)
    reply.status(202)
    reply.header('location', `/api/v1/agent-runs/${run.id}`)
    return { runId: run.id }
  })

  app.get('/api/v1/agent-runs/:id', async (request) => {
    const run = await callHarness(() => deps.harness.getRun(runIdOf(request)))
    if (!run) throw new AppError('AGENT_RUN_NOT_FOUND')
    return toRunDto(run)
  })

  app.post('/api/v1/agent-sessions', async (request, reply) => {
    const input = createAgentSessionInputSchema.parse(request.body ?? {})
    const created = await callHarness(() =>
      deps.harness.createSession(
        {
          entrypoint: input.entrypoint,
          scope: input.scope,
          ...(input.title === undefined ? {} : { title: input.title })
        },
        requireIdempotencyKey(request)
      )
    )
    reply.status(created.created ? 201 : 200)
    reply.header('location', `/api/v1/agent-sessions/${created.session.id}`)
    const dto: AgentSessionDto = {
      ...created.session,
      messages: [],
      activeRunId: null,
      runs: []
    }
    return dto
  })

  app.get('/api/v1/agent-sessions', async (request) => {
    const query = request.query as Record<string, unknown>
    const entrypoint = typeof query.entrypoint === 'string' ? query.entrypoint : ''
    const scopeKind = typeof query.scopeKind === 'string' ? query.scopeKind : ''
    const scopeId = typeof query.scopeId === 'string' ? query.scopeId : ''
    if (entrypoint === '' || scopeKind === '' || scopeId === '') {
      throw new AppError('REQUEST_INVALID', {
        field: 'entrypoint',
        reason: 'entrypoint, scopeKind and scopeId are required'
      })
    }
    const rawLimit = typeof query.limit === 'string' ? Number(query.limit) : 20
    const limit = Number.isSafeInteger(rawLimit) ? Math.min(100, Math.max(1, rawLimit)) : 20
    return {
      items: await callHarness(() =>
        deps.harness.listSessions({
          entrypoint,
          scope: { kind: scopeKind, id: scopeId },
          includeArchived: query.includeArchived === 'true',
          limit,
          ...(typeof query.cursor === 'string' ? { cursor: query.cursor } : {})
        })
      )
    }
  })

  // 会话查询先判定会话行：存在但没有任何 run 与不存在必须给出不同结果。
  app.get('/api/v1/agent-sessions/:id', async (request) => {
    const sessionId = (request.params as { id: string }).id
    // 非法标识不可能命中已落库会话；它也不满足 ProblemDetails 的 details 约束，
    // 因此按无细节的 404 返回，避免超长 id 把错误渲染本身变成 500。
    if (!isId('agentSession', sessionId)) throw new AppError('AGENT_SESSION_NOT_FOUND')
    const session = await callHarness(() => deps.harness.getSession(sessionId))
    if (!session) throw new AppError('AGENT_SESSION_NOT_FOUND', { sessionId })
    const activeRun = [...session.runs]
      .reverse()
      .find((run) => run.depth === 0 && !isTerminalRunStatus(run.status))
    const dto: AgentSessionDto = {
      id: session.id,
      entrypoint: session.entrypoint,
      scope: session.scope,
      title: session.title,
      titleSource: session.titleSource,
      state: session.state,
      messages: session.messages,
      rowVersion: session.rowVersion,
      activeRunId: activeRun?.id ?? null,
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      archivedAt: session.archivedAt,
      // 超过窗口时保留最近的 run：创建序升序存储，取尾部并保持窗口内顺序。
      runs: session.runs.slice(-AGENT_SESSION_RUN_LIMIT).map(toRunDto)
    }
    return dto
  })

  app.patch('/api/v1/agent-sessions/:id', async (request) => {
    const sessionId = (request.params as { id: string }).id
    if (!isId('agentSession', sessionId)) throw new AppError('AGENT_SESSION_NOT_FOUND')
    const input = patchAgentSessionInputSchema.parse(request.body ?? {})
    const current = await callHarness(() => deps.harness.getSession(sessionId))
    if (!current) throw new AppError('AGENT_SESSION_NOT_FOUND', { sessionId })
    const session = await callHarness(() =>
      deps.harness.updateSession(sessionId, ifMatch(request), input.state ?? current.state, input.title)
    )
    const loaded = await callHarness(() => deps.harness.getSession(sessionId))
    if (!loaded) throw new AppError('AGENT_SESSION_NOT_FOUND', { sessionId })
    const activeRun = [...loaded.runs]
      .reverse()
      .find((run) => run.depth === 0 && !isTerminalRunStatus(run.status))
    const dto: AgentSessionDto = {
      ...session,
      messages: loaded.messages,
      activeRunId: activeRun?.id ?? null,
      runs: loaded.runs.slice(-AGENT_SESSION_RUN_LIMIT).map(toRunDto)
    }
    return dto
  })

  app.delete('/api/v1/agent-sessions/:id', async (request, reply) => {
    const sessionId = (request.params as { id: string }).id
    if (!isId('agentSession', sessionId)) throw new AppError('AGENT_SESSION_NOT_FOUND')
    await callHarness(() => deps.harness.archiveSession(sessionId, ifMatch(request)))
    return reply.status(204).send()
  })

  // 父 run 必须存在才能谈“它的子级”：空列表只表示存在但没有派发过子 Agent。
  app.get('/api/v1/agent-runs/:id/children', async (request) => {
    const parentRunId = runIdOf(request)
    const parent = await callHarness(() => deps.harness.getRun(parentRunId))
    if (!parent) throw new AppError('AGENT_RUN_NOT_FOUND')
    const children = await callHarness(() => deps.harness.listChildRuns(parentRunId))
    return { items: children.slice(0, CHILD_RUN_LIMIT).map(toRunDto) }
  })

  // 挂起审批按 run 定位：客户端只知道 run，需要先取到审批 id 才能发起决策。
  app.get('/api/v1/agent-runs/:id/approvals/pending', async (request) => {
    const runId = runIdOf(request)
    const run = await callHarness(() => deps.harness.getRun(runId))
    if (!run) throw new AppError('AGENT_RUN_NOT_FOUND')
    const approval = await deps.store.findPendingApprovalInTree(runId)
    return approval ? toApprovalDto(approval) : null
  })

  app.post('/api/v1/agent-runs/:id/interrupt', async (request, reply) => {
    const runId = runIdOf(request)
    await callHarness(() => deps.harness.interrupt(runId))
    return reply.status(202).send()
  })

  app.post('/api/v1/agent-runs/:id/resume', async (request, reply) => {
    const runId = runIdOf(request)
    const run = await callHarness(() => deps.harness.resume(runId))
    reply.status(202)
    reply.header('location', `/api/v1/agent-runs/${run.id}`)
    return { runId: run.id }
  })

  app.post('/api/v1/agent-runs/:id/steer', async (request, reply) => {
    const runId = runIdOf(request)
    const input = agentSteerInputSchema.parse(request.body ?? {})
    await callHarness(() => deps.harness.steer(runId, input.text))
    return reply.status(202).send()
  })

  app.post('/api/v1/agent-runs/:id/inject-context', async (request, reply) => {
    const runId = runIdOf(request)
    const input = agentInjectContextInputSchema.parse(request.body ?? {})
    await callHarness(() => deps.harness.injectContext(runId, input.text))
    return reply.status(202).send()
  })

  app.post('/api/v1/agent-runs/:id/answers', async (request, reply) => {
    const runId = runIdOf(request)
    const input = agentAskUserAnswerSchema.parse(request.body ?? {})
    await callHarness(() => deps.harness.answerUser(runId, input))
    return reply.status(202).send()
  })

  app.get('/api/v1/agent-runs/:id/events', async (request, reply) => {
    const runId = runIdOf(request)
    const after = parseAfter(request)
    const run = await callHarness(() => deps.harness.getRun(runId))
    if (!run) throw new AppError('AGENT_RUN_NOT_FOUND')
    openAgentEventStream({ request, reply, harness: deps.harness, runId, after })
  })

  app.get('/api/v1/agent-runs/:id/events/history', async (request) => {
    const runId = runIdOf(request)
    const run = await callHarness(() => deps.harness.getRun(runId))
    if (!run) throw new AppError('AGENT_RUN_NOT_FOUND')
    return { items: await deps.store.readEvents(runId, parseAfter(request)) }
  })

  // 决策请求体只接受决定本身；客户端不参与审批绑定。
  app.post('/api/v1/agent-approvals/:id/decide', async (request, reply) => {
    const approvalId = approvalIdOf(request)
    const input = agentApprovalDecisionSchema.parse(request.body ?? {})
    await callHarness(() => deps.harness.decideApproval(approvalId, input.decision))
    return reply.status(202).send()
  })

  app.get('/api/v1/agent-approvals/:id', async (request) => {
    const approval = await callHarness(() => deps.harness.getApproval(approvalIdOf(request)))
    if (!approval) throw new AppError('AGENT_APPROVAL_NOT_FOUND')
    return toApprovalDto(approval)
  })
}
