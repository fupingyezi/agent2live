import { z } from 'zod'

const memoryIdSchema = z.string().min(1).max(64)
const timestampSchema = z.number().int().nonnegative()

/** 记忆种类：事实、偏好、事件与摘要。 */
export const PET_MEMORY_KINDS = ['fact', 'preference', 'event', 'summary'] as const
/** 记忆生命周期：待生效、生效、被新记忆取代、已删除。 */
export const PET_MEMORY_STATUSES = ['pending', 'active', 'superseded', 'deleted'] as const
/** 记忆来源：对话提取、用户直接录入、任务产生。 */
export const PET_MEMORY_SOURCE_KINDS = ['chat', 'user', 'task'] as const

export const petMemoryKindSchema = z.enum(PET_MEMORY_KINDS)
export const petMemoryStatusSchema = z.enum(PET_MEMORY_STATUSES)
export const petMemorySourceKindSchema = z.enum(PET_MEMORY_SOURCE_KINDS)

/** 记忆条目：supersedesId 指向被取代的旧记忆，tombstonedAt 标记软删除。 */
export const petMemoryDtoSchema = z
  .object({
    id: memoryIdSchema,
    spaceId: memoryIdSchema,
    kind: petMemoryKindSchema,
    content: z.string().min(1).max(4000),
    sourceKind: petMemorySourceKindSchema,
    sourceRef: z.string().max(128).nullable(),
    status: petMemoryStatusSchema,
    importance: z.number().int().min(1).max(5),
    confidence: z.number().int().min(0).max(100).nullable(),
    supersedesId: memoryIdSchema.nullable(),
    previousContent: z.string().max(4000).nullable().optional(),
    expiresAt: timestampSchema.nullable(),
    tombstonedAt: timestampSchema.nullable(),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
    rowVersion: z.number().int().min(1)
  })
  .strict()

export type PetMemoryDto = z.infer<typeof petMemoryDtoSchema>

export const listPetMemoriesQuerySchema = z
  .object({
    kind: petMemoryKindSchema.optional(),
    status: petMemoryStatusSchema.optional(),
    sourceKind: petMemorySourceKindSchema.optional(),
    search: z.string().trim().min(1).max(200).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    cursor: z.string().min(1).max(128).optional()
  })
  .strict()

export type ListPetMemoriesQuery = z.infer<typeof listPetMemoriesQuerySchema>

export interface PetMemoryListResult {
  items: PetMemoryDto[]
  nextCursor: string | null
}

/** 新建记忆：新建后为 pending，需显式转为 active 才会进入检索。 */
export const createPetMemoryInputSchema = z
  .object({
    kind: petMemoryKindSchema,
    content: z.string().trim().min(1).max(4000),
    sourceKind: petMemorySourceKindSchema,
    supersedesId: memoryIdSchema.optional(),
    sourceRef: z.string().trim().min(1).max(128).optional(),
    importance: z.number().int().min(1).max(5).default(3),
    confidence: z.number().int().min(0).max(100).optional()
  })
  .strict()

export type CreatePetMemoryInput = z.infer<typeof createPetMemoryInputSchema>

/** 记忆补丁：只能改状态、重要度或正文，至少提供一项。 */
export const patchPetMemoryInputSchema = z
  .object({
    status: z.enum(['active', 'superseded', 'deleted']).optional(),
    importance: z.number().int().min(1).max(5).optional(),
    content: z.string().trim().min(1).max(4000).optional()
  })
  .strict()
  .refine(
    (value) => value.status !== undefined || value.importance !== undefined || value.content !== undefined,
    { message: 'PATCH_EMPTY' }
  )

export type PatchPetMemoryInput = z.infer<typeof patchPetMemoryInputSchema>

export interface PetMemoryRetrieved {
  itemId: string
  content: string
  sourceKind: (typeof PET_MEMORY_SOURCE_KINDS)[number]
  sourceRef: string | null
}
