import { z } from 'zod'
import {
  staticToolUI,
  AgentRuntimeError,
  defineTool,
  type ToolContext,
  type ToolHandle
} from '@agent2live/agent-runtime'
import {
  hashCanonical,
  userTaskCancelSchema,
  userTaskCreateSchema,
  userTaskDtoSchema,
  userTaskListSchema,
  userTaskScheduleSchema,
  userTaskUpdateSchema,
  type UserTaskScope
} from '@agent2live/contracts'
import { PET_DIRECT_CHAT_ID } from '../../domains/pet'
import { AGENT_DEBUG_CHAT_ID } from '../agent/agent-definitions'
import type { UserTaskService } from './user-tasks'

export function taskScope({
  scope,
  sessionId,
  definitionId
}: Pick<ToolContext, 'scope' | 'definitionId' | 'sessionId'>): UserTaskScope {
  if (definitionId === PET_DIRECT_CHAT_ID && scope?.kind === 'pet') return { kind: 'pet', id: scope.id }
  if (definitionId === AGENT_DEBUG_CHAT_ID) {
    if (scope?.kind === 'project' || scope?.kind === 'artProject') return { kind: 'project', id: scope.id }
    if (sessionId) return { kind: 'debug', id: sessionId }
  }
  throw new AgentRuntimeError('TOOL_SCOPE_DENIED', {})
}

const write = {
  version: '1.0.0',
  approval: 'policy',
  approvalReview: 'generic',
  approvalPreview: (input: unknown) => JSON.stringify(input, null, 2),
  sideEffect: 'workspace-write',
  concurrency: 'exclusive',
  timeoutMs: 2000,
  maxOutputBytes: 40_000,
  outputSchema: userTaskDtoSchema
} as const

function key({ runId, callId }: ToolContext): string {
  return hashCanonical({ runId, callId })
}

export function createUserTaskTools(tasks: UserTaskService): ToolHandle[] {
  return [
    defineTool({
      ...write,
      id: 'task.create',
      ui: staticToolUI('edit', '创建待办'),
      description: '创建当前范围的个人待办，可按顺序列出步骤。',
      inputSchema: userTaskCreateSchema,
      execute: async (input, ctx) => tasks.create(taskScope(ctx), input, key(ctx))
    }),
    defineTool({
      ...write,
      id: 'task.list',
      ui: staticToolUI('read', '查看待办'),
      description: '查看当前范围的个人待办、步骤、进度和提醒。每页 5 条，offset 从 0 开始。',
      approval: 'never',
      sideEffect: 'read',
      concurrency: 'safe',
      maxOutputBytes: 180_000,
      inputSchema: userTaskListSchema,
      outputSchema: z
        .object({ items: z.array(userTaskDtoSchema), nextOffset: z.number().nullable() })
        .strict(),
      execute: async ({ offset = 0 }, ctx) => {
        const items = tasks.list(taskScope(ctx), 6, offset)
        return { items: items.slice(0, 5), nextOffset: items.length > 5 ? offset + 5 : null }
      }
    }),
    defineTool({
      ...write,
      id: 'task.update',
      ui: staticToolUI('edit', '更新待办'),
      description: '根据待办版本更新标题、状态或完整步骤。完成时停止提醒。',
      inputSchema: userTaskUpdateSchema,
      execute: async (input, ctx) => tasks.update(taskScope(ctx), input, key(ctx))
    }),
    defineTool({
      ...write,
      id: 'task.schedule',
      ui: staticToolUI('edit', '设置提醒'),
      description:
        '设置或替换待办提醒。先确认不明确的时间，使用 YYYY-MM-DDTHH:mm 当地时间和 IANA 时区。支持一次、每天、每周。退出后重开时合并补发。',
      inputSchema: userTaskScheduleSchema,
      execute: async (input, ctx) => tasks.schedule(taskScope(ctx), input, key(ctx))
    }),
    defineTool({
      ...write,
      id: 'task.cancel',
      ui: staticToolUI('edit', '取消待办或提醒'),
      description: '取消提醒（reminder）或取消整条个人待办及提醒（task）。不能控制外部任务。',
      inputSchema: userTaskCancelSchema,
      execute: async (input, ctx) => tasks.cancel(taskScope(ctx), input, key(ctx))
    })
  ]
}
