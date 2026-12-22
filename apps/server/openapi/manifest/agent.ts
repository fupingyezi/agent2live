import { z } from 'zod'
import {
  fileGrantParamsSchema,
  toolSettingSchema,
  webConfigurationSchema,
  userTaskClaimSchema,
  userTaskCreateSchema,
  userTaskParamsSchema,
  userTaskPatchSchema,
  userTaskScopeSchema,
  userTaskTimeSchema,
  agentApprovalDecisionSchema,
  agentAskUserAnswerSchema,
  agentInjectContextInputSchema,
  agentSteerInputSchema,
  createAgentRunRequestSchema,
  createAgentSessionInputSchema,
  patchAgentSessionInputSchema,
  skillApproveInputSchema,
  skillRefSchema
} from '@agent2live/contracts'
import { empty, id, json, params, sse, type OperationSpec } from './types'

const agentEventsQuerySchema = z.object({
  after: z.coerce.number().int().min(0).optional()
})

const runParams = params({ id: id('arun') })

const sessionParams = params({ id: id('ases') })

const sessionListQuerySchema = z.object({
  entrypoint: z.string().min(1).max(64),
  scopeKind: z.string().min(1).max(64),
  scopeId: z.string().min(1).max(64),
  includeArchived: z.enum(['true', 'false']).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().min(1).optional()
})

const approvalParams = params({ id: id('aapr') })

const eventHash = 'a'.repeat(64)

const eventStreamExample =
  'id: 1\nevent: tool.call.requested\ndata: {"schemaVersion":"agent-chunk/2","eventId":"aevt_01J00000000000000000000000","runId":"arun_01J00000000000000000000000","parentRunId":null,"seq":1,"kind":"tool.call.requested","emittedAt":1760000000000,"eventHash":"' +
  eventHash +
  '","payload":{"call":{"id":"wf_1","name":"tool.echo","argumentsJson":"{}"}},"surfaceOp":"none"}\n\n' +
  'event: agent.run.finished\ndata: {"runId":"arun_01J00000000000000000000000","status":"completed"}\n\n'

const taskPath = '/api/v1/user-tasks/:kind/:id'

const taskChange = {
  group: 'agent',
  tag: '任务',
  params: userTaskParamsSchema,
  headers: ['if-match', 'idempotency-key'],
  responses: { 200: json('UserTaskDto') }
} satisfies Partial<OperationSpec>

export const agentOperations: OperationSpec[] = [
  {
    group: 'agent',
    tag: '智能体',
    method: 'GET',
    path: '/api/v1/file-grants',
    operationId: 'fileGrants.list',
    summary: '列出目录授权范围',
    responses: { 200: json('FileGrantCatalog') }
  },
  {
    group: 'agent',
    tag: '智能体',
    method: 'DELETE',
    path: '/api/v1/file-grants/:rootId',
    operationId: 'fileGrants.revoke',
    summary: '撤销目录授权',
    params: fileGrantParamsSchema,
    responses: { 204: empty }
  },
  {
    group: 'agent',
    tag: '智能体',
    method: 'GET',
    path: '/api/v1/agent-tool-settings',
    operationId: 'toolSettings.list',
    summary: '查看助手工具状态',
    responses: { 200: json('AssistantToolStatuses') }
  },
  {
    group: 'agent',
    tag: '智能体',
    method: 'PATCH',
    path: '/api/v1/agent-tool-settings',
    operationId: 'toolSettings.update',
    summary: '更新助手工具开关',
    request: { kind: 'json', schema: toolSettingSchema },
    responses: { 200: json('AssistantToolStatuses') }
  },
  {
    group: 'agent',
    tag: '智能体',
    method: 'GET',
    path: '/api/v1/agent-tool-reviews',
    operationId: 'toolSettings.pending',
    summary: '查看待审批的工具请求',
    responses: { 200: json('PendingToolReviews') }
  },
  {
    group: 'agent',
    tag: '智能体',
    method: 'GET',
    path: '/api/v1/extensions/web-research',
    operationId: 'webResearch.settings',
    summary: '查看联网查证服务',
    responses: { 200: json('WebSettings') }
  },
  {
    group: 'agent',
    tag: '智能体',
    method: 'PATCH',
    path: '/api/v1/extensions/web-research',
    operationId: 'webResearch.configure',
    summary: '更新联网查证绑定',
    request: { kind: 'json', schema: webConfigurationSchema },
    responses: { 200: json('WebSettings') }
  },
  {
    group: 'agent',
    tag: '智能体',
    method: 'GET',
    path: '/api/v1/agent-runs/:runId/web-sources',
    operationId: 'webResearch.sources',
    summary: '查看运行中的网页来源',
    params: params({ runId: id('arun') }),
    responses: { 200: json('WebSourceListResponse') }
  },

  {
    group: 'agent',
    tag: '任务',
    method: 'GET',
    path: taskPath,
    operationId: 'userTask.list',
    summary: '查看个人待办',
    params: userTaskScopeSchema,
    responses: { 200: json('UserTaskListResponse') }
  },
  {
    group: 'agent',
    tag: '任务',
    method: 'POST',
    path: taskPath,
    operationId: 'userTask.create',
    summary: '创建个人待办',
    params: userTaskScopeSchema,
    request: { kind: 'json', schema: userTaskCreateSchema },
    headers: ['idempotency-key'],
    responses: { 200: json('UserTaskDto') }
  },
  {
    ...taskChange,
    method: 'PATCH',
    path: taskPath + '/:taskId',
    operationId: 'userTask.update',
    summary: '更新个人待办',
    request: { kind: 'json', schema: userTaskPatchSchema }
  },
  {
    ...taskChange,
    method: 'DELETE',
    path: taskPath + '/:taskId',
    operationId: 'userTask.cancel',
    summary: '取消个人待办和关联提醒'
  },
  {
    ...taskChange,
    method: 'PUT',
    path: taskPath + '/:taskId/reminder',
    operationId: 'userTask.schedule',
    summary: '设置或替换提醒',
    request: { kind: 'json', schema: userTaskTimeSchema }
  },
  {
    ...taskChange,
    method: 'DELETE',
    path: taskPath + '/:taskId/reminder',
    operationId: 'userTask.cancelReminder',
    summary: '取消提醒'
  },
  {
    group: 'agent',
    tag: '任务',
    method: 'POST',
    path: '/api/v1/user-reminders/claim',
    operationId: 'userTask.claim',
    summary: '领取一条到期提醒',
    description: '指定桌宠时只领取该桌宠的提醒。省略时领取工作台的项目与调试提醒。',
    request: { kind: 'json', schema: userTaskClaimSchema },
    responses: { 200: json('UserTaskNoticeResponse') }
  },

  {
    group: 'agent',
    method: 'GET',
    path: '/api/v1/agent-runtime/capabilities',
    operationId: 'agent.runtime.capabilities',
    tag: '智能体',
    summary: '获取 Agent 运行时能力',
    description: '只读报告本机沙箱后端能力；不可用时 reason 给出原因。',
    responses: { 200: json('AgentRuntimeCapabilitiesResponse') }
  },
  {
    group: 'agent',
    method: 'POST',
    path: '/api/v1/agent-runs',
    operationId: 'agent.run.create',
    tag: '智能体',
    summary: '创建 Agent 运行',
    description: '幂等键固定放在请求体 idempotencyKey；返回 202 与 run 的 Location。',
    request: { kind: 'json', schema: createAgentRunRequestSchema },
    responseHeaders: ['location'],
    responses: { 202: json('AgentRunStartResult') }
  },
  {
    group: 'agent',
    method: 'GET',
    path: '/api/v1/agent-runs/:id',
    operationId: 'agent.run.get',
    tag: '智能体',
    summary: '获取 Agent 运行',
    params: runParams,
    responses: { 200: json('AgentRunResponse') }
  },
  {
    group: 'agent',
    method: 'GET',
    path: '/api/v1/agent-runs/:id/children',
    operationId: 'agent.run.children',
    tag: '智能体',
    summary: '获取工作流的子 Agent 运行',
    description:
      '只返回直接子 run，按创建顺序；父 run 不存在时以 AGENT_RUN_NOT_FOUND 拒绝。子 run 的创建仍只由编排工具触发。',
    params: runParams,
    responses: { 200: json('AgentChildRunListResponse') }
  },
  {
    group: 'agent',
    method: 'GET',
    path: '/api/v1/agent-runs/:id/approvals/pending',
    operationId: 'agent.run.pendingApproval',
    tag: '智能体',
    summary: '获取运行中挂起的审批',
    description:
      '返回该 run 最早的 pending 审批；没有挂起审批时返回 null。run 不存在时以 AGENT_RUN_NOT_FOUND 拒绝。',
    params: runParams,
    responses: { 200: json('AgentPendingApprovalResponse') }
  },
  {
    group: 'agent',
    method: 'POST',
    path: '/api/v1/agent-sessions',
    operationId: 'agent.session.create',
    tag: '智能体',
    summary: '创建 Agent Session',
    description: '每个 Idempotency-Key 创建一条独立 Session；同键重放返回原 Session。',
    request: { kind: 'json', schema: createAgentSessionInputSchema },
    headers: ['idempotency-key'],
    responseHeaders: ['location'],
    responses: { 200: json('AgentSessionResponse'), 201: json('AgentSessionResponse') }
  },
  {
    group: 'agent',
    method: 'GET',
    path: '/api/v1/agent-sessions',
    operationId: 'agent.session.list',
    tag: '智能体',
    summary: '列出阶段会话历史',
    description: '按 entrypoint 与完整 scope 查询有用户消息的 Session，默认排除归档项。',
    query: sessionListQuerySchema,
    responses: { 200: json('AgentSessionSummaryListResponse') }
  },
  {
    group: 'agent',
    method: 'GET',
    path: '/api/v1/agent-sessions/:id',
    operationId: 'agent.session.get',
    tag: '智能体',
    summary: '获取 Agent 会话',
    description:
      '返回 Session 状态、system/user/assistant/tool 四类消息、活动 Run 与最近 100 个 Run；会话不存在时以 AGENT_SESSION_NOT_FOUND 拒绝。',
    params: sessionParams,
    responses: { 200: json('AgentSessionResponse') }
  },
  {
    group: 'agent',
    method: 'DELETE',
    path: '/api/v1/agent-sessions/:id',
    operationId: 'agent.session.archive',
    tag: '智能体',
    summary: '归档 Agent 会话',
    description: '归档只隐藏历史，不删除 Run、事件、候选或产物。',
    params: sessionParams,
    headers: ['if-match'],
    responses: { 204: empty }
  },
  {
    group: 'agent',
    method: 'PATCH',
    path: '/api/v1/agent-sessions/:id',
    operationId: 'agent.session.patch',
    tag: '智能体',
    summary: '更新 Agent Session 状态',
    description: '使用 If-Match 整体替换草稿、模型与滚动位置；消息由 durable 事件派生，不通过此接口写入。',
    params: sessionParams,
    request: { kind: 'json', schema: patchAgentSessionInputSchema },
    headers: ['if-match'],
    responses: { 200: json('AgentSessionResponse') }
  },
  {
    group: 'agent',
    method: 'POST',
    path: '/api/v1/agent-runs/:id/interrupt',
    operationId: 'agent.run.interrupt',
    tag: '智能体',
    summary: '中断 Agent 运行',
    params: runParams,
    responses: { 202: empty }
  },
  {
    group: 'agent',
    method: 'POST',
    path: '/api/v1/agent-runs/:id/resume',
    operationId: 'agent.run.resume',
    tag: '智能体',
    summary: '恢复等待中的 Agent 运行',
    description:
      '进程重启后显式恢复 waiting_user 或可安全恢复的非终态 run；终态 run 以 AGENT_RUN_NOT_ACTIVE 拒绝。',
    params: runParams,
    responseHeaders: ['location'],
    responses: { 202: json('AgentRunStartResult') }
  },
  {
    group: 'agent',
    method: 'POST',
    path: '/api/v1/agent-runs/:id/steer',
    operationId: 'agent.run.steer',
    tag: '智能体',
    summary: '向运行中 Agent 转向',
    params: runParams,
    request: { kind: 'json', schema: agentSteerInputSchema },
    responses: { 202: empty }
  },
  {
    group: 'agent',
    method: 'POST',
    path: '/api/v1/agent-runs/:id/inject-context',
    operationId: 'agent.run.injectContext',
    tag: '智能体',
    summary: '向运行中 Agent 补充上下文',
    params: runParams,
    request: { kind: 'json', schema: agentInjectContextInputSchema },
    responses: { 202: empty }
  },
  {
    group: 'agent',
    method: 'POST',
    path: '/api/v1/agent-runs/:id/answers',
    operationId: 'agent.run.answer',
    tag: '智能体',
    summary: '回答挂起中的提问',
    params: runParams,
    request: { kind: 'json', schema: agentAskUserAnswerSchema },
    responses: { 202: empty }
  },
  {
    group: 'agent',
    method: 'GET',
    path: '/api/v1/agent-runs/:id/events',
    operationId: 'agent.run.events',
    tag: '智能体',
    summary: '订阅 Agent 运行事件流',
    description:
      'SSE 帧的 data 为 agent-chunk/2 JSON；durable 事件的 id 为 seq，终态追加 agent.run.finished 帧后关闭。',
    params: runParams,
    query: agentEventsQuerySchema,
    responses: {
      200: sse('Server-Sent Events；data 为 agent-chunk/2 JSON 字符串', eventStreamExample)
    }
  },
  {
    group: 'agent',
    method: 'GET',
    path: '/api/v1/agent-runs/:id/events/history',
    operationId: 'agent.run.events.history',
    tag: '智能体',
    summary: '回放 Agent 运行历史事件',
    description: '按事件 seq 返回 durable 事件快照，查询参数 after 与 SSE 使用同一游标语义。',
    params: runParams,
    query: agentEventsQuerySchema,
    responses: { 200: json('AgentEventListResponse') }
  },
  {
    group: 'agent',
    method: 'POST',
    path: '/api/v1/agent-approvals/:id/decide',
    operationId: 'agent.approval.decide',
    tag: '智能体',
    summary: '决策本地审批请求',
    description: '请求体只接受 decision；审批决定写入审批行并恢复等待中的运行。',
    params: approvalParams,
    request: { kind: 'json', schema: agentApprovalDecisionSchema },
    responses: { 202: empty }
  },
  {
    group: 'agent',
    method: 'GET',
    path: '/api/v1/agent-approvals/:id',
    operationId: 'agent.approval.get',
    tag: '智能体',
    summary: '获取本地审批请求',
    description: '只返回审批进度字段；调用记录与绑定 hash 不对外暴露。',
    params: approvalParams,
    responses: { 200: json('AgentApprovalResponse') }
  },
  {
    group: 'agent',
    method: 'POST',
    path: '/api/v1/skills/:id/:version/approve',
    operationId: 'skills.approve',
    tag: '智能体',
    summary: '批准 Skill 版本',
    description:
      '把磁盘当前内容固定为该版本可运行的快照并记录规范 hash；请求体可带已审阅的 expectedHash，与磁盘当前 hash 不一致时以 SKILL_HASH_CHANGED 拒绝。内容 hash 变化后需重新批准，未批准的版本不进入运行上下文。',
    params: params({
      id: skillRefSchema.shape.id,
      version: skillRefSchema.shape.version
    }),
    request: { kind: 'json', schema: skillApproveInputSchema },
    responses: { 200: json('SkillApprovalResponse') }
  }
]
