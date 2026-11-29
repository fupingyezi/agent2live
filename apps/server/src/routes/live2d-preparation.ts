import type { FastifyInstance, FastifyRequest } from 'fastify'
import {
  decisionLive2DAuditInputSchema,
  markLive2DPreparationReadyInputSchema,
  startLive2DAuditInputSchema
} from '@agent2live/contracts'
import { etagFor, parseIfMatch } from '../http/conditional'
import type { Live2DPreparationService } from '../live2d/preparation/audit-service'
import { idsOf, requireIdempotencyKey } from './helpers'

export interface Live2DPreparationRouteDeps {
  live2dPreparation: Live2DPreparationService
}

function ifMatch(request: FastifyRequest): number {
  const value = request.headers['if-match']
  return parseIfMatch(Array.isArray(value) ? value[0] : value)
}

/**
 * 审计与完成准备的路由只做校验和转发：耗时发生在共享运行里，请求内不等 Provider。
 * 同一幂等键的重复创建由运行存储收敛，响应始终返回同一组审计与运行标识。
 */
export function registerLive2DPreparationRoutes(
  app: FastifyInstance,
  deps: Live2DPreparationRouteDeps
): void {
  const audits = '/api/v1/live2d-project-versions/:id/preparation/audits'
  const ready = '/api/v1/live2d-project-versions/:id/preparation/ready'

  app.post(audits, async (request, reply) => {
    const { id } = request.params as { id: string }
    const key = requireIdempotencyKey(request)
    const input = startLive2DAuditInputSchema.parse(request.body)
    const started = await deps.live2dPreparation.startAudit(id, input, key, idsOf(request))
    reply.status(202).header('location', `${audits.replace(':id', id)}/${started.auditId}`)
    return started
  })

  app.get(audits, async (request) => {
    const { id } = request.params as { id: string }
    return { items: deps.live2dPreparation.listAudits(id) }
  })

  app.get(`${audits}/:auditId`, async (request) => {
    const { id, auditId } = request.params as { id: string; auditId: string }
    return deps.live2dPreparation.getAudit(id, auditId)
  })

  app.post(`${audits}/:auditId/decisions`, async (request) => {
    const { id, auditId } = request.params as { id: string; auditId: string }
    const input = decisionLive2DAuditInputSchema.parse(request.body)
    return deps.live2dPreparation.decide(id, auditId, input, idsOf(request))
  })

  app.post(ready, async (request, reply) => {
    const { id } = request.params as { id: string }
    const expected = ifMatch(request)
    const input = markLive2DPreparationReadyInputSchema.parse(request.body)
    const body = deps.live2dPreparation.markReady(id, expected, input.auditId, idsOf(request))
    reply.header('etag', etagFor(body.rowVersion))
    return body
  })
}
