import { z } from 'zod'

const memoryIdSchema = z.string().min(1).max(64)
const timestampSchema = z.number().int().nonnegative()

export const PET_MEMORY_KINDS = ['fact', 'preference', 'event', 'summary'] as const
export const PET_MEMORY_STATUSES = ['pending', 'active', 'superseded', 'deleted'] as const
export const PET_MEMORY_SOURCE_KINDS = ['chat', 'user', 'task'] as const

export const petMemoryKindSchema = z.enum(PET_MEMORY_KINDS)
export const petMemoryStatusSchema = z.enum(PET_MEMORY_STATUSES)
export const petMemorySourceKindSchema = z.enum(PET_MEMORY_SOURCE_KINDS)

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

export const createPetMemoryInputSchema = z
  .object({
    kind: petMemoryKindSchema,
    content: z.string().trim().min(1).max(4000),
    sourceKind: petMemorySourceKindSchema,
    sourceRef: z.string().trim().min(1).max(128).optional(),
    importance: z.number().int().min(1).max(5).default(3),
    confidence: z.number().int().min(0).max(100).optional()
  })
  .strict()

export type CreatePetMemoryInput = z.infer<typeof createPetMemoryInputSchema>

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
