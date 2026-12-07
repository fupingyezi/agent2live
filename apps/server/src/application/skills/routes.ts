import type { FastifyInstance } from 'fastify'
import { skillApproveInputSchema, skillRefSchema } from '@agent2live/contracts'
import { AgentRuntimeError } from '@agent2live/agent-runtime'
import { AppError } from '../../platform/errors'
import type { DiskSkillStore } from './store'

export interface SkillRouteDeps {
  skills: DiskSkillStore
}

/** Skill 存储错误只保留稳定错误码：ProblemDetails 的 details schema 未开放内部诊断字段。 */
async function callSkills<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (error instanceof AgentRuntimeError) throw new AppError(error.code)
    throw error
  }
}

export function registerSkillRoutes(app: FastifyInstance, deps: SkillRouteDeps): void {
  // 参数同时是磁盘定位：先用与存储相同的引用 schema 校验，非法 id 或版本在触盘前即 400。
  // 请求体可带已审阅 hash；提供时磁盘内容必须仍然一致，否则 409 让调用方重新审批。
  app.post('/api/v1/skills/:id/:version/approve', async (request) => {
    const ref = skillRefSchema.parse(request.params)
    const input = skillApproveInputSchema.parse(request.body ?? {})
    const dto = await callSkills(() => deps.skills.approveSkill(ref.id, ref.version, input.expectedHash))
    if (!dto) throw new AppError('SKILL_NOT_FOUND')
    return dto
  })
}
