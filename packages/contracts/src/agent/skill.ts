import { z } from 'zod'

/** Skill id 同时用作磁盘目录名，限定字符集避免路径拼接歧义。 */
const skillIdSchema = z.string().regex(/^[a-z][a-z0-9._-]{1,63}$/)

/** 版本固定三段数字，避免预发布与构建元数据进入目录名。 */
const skillVersionSchema = z.string().regex(/^\d+\.\d+\.\d+$/)

const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/)

export const SKILL_MANIFEST_SCHEMA_VERSION = 'skill-manifest/1' as const

export const SKILL_STATUSES = ['active', 'pending_reapproval'] as const

export type SkillStatus = (typeof SKILL_STATUSES)[number]

export const skillStatusSchema = z.enum(SKILL_STATUSES)

export const skillManifestSchema = z
  .object({
    schemaVersion: z.literal(SKILL_MANIFEST_SCHEMA_VERSION),
    id: skillIdSchema,
    version: skillVersionSchema,
    title: z.string().min(1).max(200),
    description: z.string().trim().min(1).max(500).optional(),
    instructions: z.literal('instructions.md'),
    references: z
      .array(
        z
          .string()
          .max(128)
          .regex(/^references\/[A-Za-z0-9._-]+\.(md|txt)$/)
      )
      .max(50),
    resources: z
      .array(
        z
          .string()
          .max(128)
          .regex(/^resources\/[A-Za-z0-9._-]+\.(png|jpg|jpeg|webp)$/)
      )
      .max(50),
    allowedTools: z.array(z.string().min(1).max(128)).max(50),
    invocation: z
      .object({
        model: z.boolean(),
        user: z.boolean()
      })
      .strict()
      .optional(),
    limits: z
      .object({
        maxReferenceBytes: z.number().int().positive().max(1_048_576),
        maxTotalBytes: z.number().int().positive().max(8_388_608)
      })
      .strict()
  })
  .strict()

export type SkillManifest = z.infer<typeof skillManifestSchema>

export const skillRefSchema = z
  .object({
    id: skillIdSchema,
    version: skillVersionSchema
  })
  .strict()

export type SkillRef = z.infer<typeof skillRefSchema>

/** 批准请求体：可选的已审阅 hash，提供时磁盘内容必须与之一致。 */
export const skillApproveInputSchema = z
  .object({
    expectedHash: sha256Schema.optional()
  })
  .strict()

export type SkillApproveInput = z.infer<typeof skillApproveInputSchema>

export const skillDtoSchema = z
  .object({
    id: skillIdSchema,
    version: skillVersionSchema,
    hash: sha256Schema,
    title: z.string().min(1).max(200),
    status: skillStatusSchema,
    allowedTools: z.array(z.string().min(1).max(128)).max(50),
    createdAt: z.number().int().nonnegative()
  })
  .strict()

export type SkillDto = z.infer<typeof skillDtoSchema>

export const agentSkillBindingDtoSchema = z
  .object({
    id: z.string().min(1).max(64),
    runId: z.string().min(1).max(64),
    skillId: skillIdSchema,
    skillVersion: skillVersionSchema,
    skillHash: sha256Schema,
    status: skillStatusSchema,
    createdAt: z.number().int().nonnegative()
  })
  .strict()

export type AgentSkillBindingDto = z.infer<typeof agentSkillBindingDtoSchema>
