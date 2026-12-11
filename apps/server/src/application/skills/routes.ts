import type { FastifyInstance, FastifyRequest } from 'fastify'
import { skillApproveInputSchema, skillRefSchema } from '@agent2live/contracts'
import { AgentRuntimeError } from '@agent2live/agent-runtime'
import { AppError } from '../../platform/errors'
import type { DiskSkillStore } from './store'
import type { SkillInstallPreview, SkillInstaller } from './installer'
import { mapMultipartError } from '../../platform/routes/multipart'

export interface SkillRouteDeps {
  skills: DiskSkillStore
  installer?: SkillInstaller
}

const MAX_SKILL_PACKAGE_BYTES = 8_388_608

function publicPreview(preview: SkillInstallPreview): Omit<SkillInstallPreview, 'packageEntries'> {
  const { packageEntries: _packageEntries, ...visible } = preview
  return visible
}

async function readSkillArchive(request: FastifyRequest): Promise<Uint8Array> {
  try {
    if (!request.isMultipart()) throw new Error('REQUEST_NOT_MULTIPART')
    for await (const part of request.parts()) {
      if (part.type === 'file' && part.fieldname === 'archive') {
        const bytes = await part.toBuffer()
        if (part.file.truncated || bytes.byteLength > MAX_SKILL_PACKAGE_BYTES) {
          throw new Error('FILE_TOO_LARGE')
        }
        return bytes
      }
      if (part.type === 'file') await part.toBuffer()
    }
    throw new AppError('REQUEST_INVALID', { reason: 'archive required' })
  } catch (error) {
    mapMultipartError(error)
  }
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

  if (deps.installer) {
    app.get('/api/v1/extensions/skills', async () => ({ items: deps.installer!.list() }))
    app.post('/api/v1/extensions/skill-imports/preview', async (request) => {
      const preview = await deps.installer!.previewZip(await readSkillArchive(request))
      return publicPreview(preview)
    })
    app.post('/api/v1/extensions/skill-imports', async (request) => {
      const preview = await deps.installer!.previewZip(await readSkillArchive(request))
      return deps.installer!.install(preview)
    })
    app.delete('/api/v1/extensions/skills/:id/:version', async (request, reply) => {
      const { id, version } = request.params as { id: string; version: string }
      await deps.installer!.delete(id, version)
      return reply.status(204).send()
    })
  }
}
