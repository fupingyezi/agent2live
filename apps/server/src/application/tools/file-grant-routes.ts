import type Database from 'better-sqlite3'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import {
  fileGrantParamsSchema,
  fileGrantTargetSchema,
  PET_CHAT_ENTRYPOINT,
  type FileGrantCatalog
} from '@agent2live/contracts'
import type { FileGrantService } from '../../platform/services/file-grants'

function targets(db: Database.Database): FileGrantCatalog['targets'] {
  const sessions = db
    .prepare(
      `
    select distinct s.id, s.title, coalesce(r.scope_kind, s.scope_kind) as kind,
      coalesce(r.scope_id, s.scope_id) as scope_id,
      coalesce(r.definition_id, 'pet.direct_chat') as definition_id, s.updated_at
    from agent_sessions s left join agent_runs r
      on s.id = r.session_id and r.depth = 0 and r.definition_id in ('pet.direct_chat', 'agent.debug.chat')
    where s.archived_at is null and (s.entrypoint = ? or r.id is not null)
    order by s.updated_at desc, s.id
  `
    )
    .all(PET_CHAT_ENTRYPOINT) as Array<{
    id: string
    title: string
    kind: string
    scope_id: string
    definition_id: 'pet.direct_chat' | 'agent.debug.chat'
  }>
  const projects = db
    .prepare('select id, title from art_projects where deleted_at is null order by updated_at desc, id')
    .all() as Array<{ id: string; title: string }>
  return [
    ...sessions.map((row) => ({
      target: {
        definitionId: row.definition_id,
        sessionId: row.id,
        scope: { kind: row.kind, id: row.scope_id }
      },
      label:
        (row.definition_id === 'pet.direct_chat' ? '桌宠会话 · ' : '调试会话 · ') +
        (row.title || '未命名') +
        ' · ' +
        row.id.slice(-6)
    })),
    ...projects.map((row) => ({
      target: {
        definitionId: 'artwork.prompt.suggestion' as const,
        sessionId: null,
        scope: { kind: 'artProject' as const, id: row.id }
      },
      label: '提示词项目 · ' + row.title + ' · ' + row.id.slice(-6)
    }))
  ]
}

const messageSchema = z
  .object({
    type: z.literal('files.grant'),
    id: z.string().uuid(),
    directory: z.string().min(1),
    deadline: z.number().int(),
    target: fileGrantTargetSchema
  })
  .strict()

/** 目录只能由主进程通过私有端口提交。HTTP 客户端无法指定任意宿主路径。 */
export async function receiveFileGrant(db: Database.Database, grants: FileGrantService, raw: unknown) {
  const request = messageSchema.safeParse(raw)
  if (!request.success) return null
  const { id, directory, deadline, target } = request.data
  const result = { type: 'files.granted', id, ok: false }
  try {
    const valid = targets(db).some(
      ({ target: item }) =>
        item.sessionId === target.sessionId &&
        item.definitionId === target.definitionId &&
        item.scope.kind === target.scope.kind &&
        item.scope.id === target.scope.id
    )
    if (!valid || deadline <= Date.now()) return result
    await grants.grant(target, directory, deadline)
    result.ok = true
  } catch {
    // 原始异常可能含系统路径，拒绝时仅返回操作结果。
  }
  return result
}

export function registerFileGrantRoutes(
  app: FastifyInstance,
  grants: FileGrantService,
  db: Database.Database
): void {
  app.get(
    '/api/v1/file-grants',
    async (): Promise<FileGrantCatalog> => ({
      targets: targets(db),
      grants: grants.catalog()
    })
  )
  app.delete('/api/v1/file-grants/:rootId', async (request, reply) => {
    const { rootId } = fileGrantParamsSchema.parse(request.params)
    grants.revoke(rootId)
    return reply.status(204).send()
  })
}
