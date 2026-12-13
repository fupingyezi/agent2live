import { z } from 'zod'

const entityIdSchema = z.string().min(1).max(64)

const coordinateSchema = z.number().int().min(-1_000_000).max(1_000_000)

const timestampSchema = z.number().int().nonnegative()

const rowVersionSchema = z.number().int().positive()

const petNameSchema = z.string().trim().min(1).max(100)

const motionMapSchema = z.record(z.string().min(1).max(64), z.string().min(1).max(200))

export const petWindowConfigSchema = z
  .object({
    x: coordinateSchema,
    y: coordinateSchema,
    displayId: z.number().int().min(-1).max(Number.MAX_SAFE_INTEGER),
    scale: z.number().finite().min(0.5).max(2),
    clickThrough: z.boolean()
  })
  .strict()

export type PetWindowConfig = z.infer<typeof petWindowConfigSchema>

export const petDtoSchema = z
  .object({
    id: entityIdSchema,
    name: petNameSchema,
    characterId: entityIdSchema,
    avatarAssetId: entityIdSchema.nullable(),
    activeModelId: entityIdSchema,
    window: petWindowConfigSchema,
    enabled: z.boolean(),
    lastStartedAt: timestampSchema.nullable(),
    rowVersion: rowVersionSchema,
    createdAt: timestampSchema,
    updatedAt: timestampSchema
  })
  .strict()

export type PetDto = z.infer<typeof petDtoSchema>

export const petEligibleModelDtoSchema = z
  .object({
    buildId: entityIdSchema,
    artifactId: entityIdSchema,
    characterId: entityIdSchema,
    characterName: petNameSchema,
    sourceKind: z.enum(['binder', 'external_import']),
    releasedAt: timestampSchema,
    previewAssetId: entityIdSchema.nullable(),
    available: z.boolean()
  })
  .strict()

export type PetEligibleModelDto = z.infer<typeof petEligibleModelDtoSchema>

export const petModelImportResultSchema = z
  .object({
    importId: entityIdSchema,
    artifactId: entityIdSchema,
    displayName: petNameSchema,
    entry: z.string().min(1).max(500),
    capabilities: z
      .object({
        motions: z.array(z.string().min(1).max(200)),
        expressions: z.number().int().nonnegative(),
        physics: z.boolean(),
        pose: z.boolean()
      })
      .strict()
  })
  .strict()

export type PetModelImportResult = z.infer<typeof petModelImportResultSchema>

export const createPetFromBuildInputSchema = z
  .object({
    characterId: entityIdSchema,
    buildId: entityIdSchema,
    name: petNameSchema.optional()
  })
  .strict()

export type CreatePetFromBuildInput = z.infer<typeof createPetFromBuildInputSchema>

export const createPetFromImportInputSchema = z
  .object({
    importId: entityIdSchema,
    characterId: entityIdSchema.optional(),
    name: petNameSchema.optional()
  })
  .strict()

export type CreatePetFromImportInput = z.infer<typeof createPetFromImportInputSchema>

export const createPetInputSchema = z.discriminatedUnion('source', [
  createPetFromBuildInputSchema.extend({ source: z.literal('live2d') }).strict(),
  createPetFromImportInputSchema.extend({ source: z.literal('import') }).strict()
])

export type CreatePetInput = z.infer<typeof createPetInputSchema>

export const updatePetInputSchema = z
  .object({
    name: petNameSchema.optional(),
    window: petWindowConfigSchema.optional()
  })
  .strict()
  .refine((value) => value.name !== undefined || value.window !== undefined, {
    message: 'pet patch must include name or window'
  })

export type UpdatePetInput = z.infer<typeof updatePetInputSchema>

export interface PetListResponse {
  items: PetDto[]
}

export interface PetEligibleModelListResponse {
  items: PetEligibleModelDto[]
}

export const petRuntimeDtoSchema = z
  .object({
    petId: entityIdSchema,
    artifactId: entityIdSchema,
    artifactHash: z.string().regex(/^[0-9a-f]{64}$/),
    bindingId: entityIdSchema,
    personaVersionId: entityIdSchema,
    personaName: z.string().trim().min(1).max(100),
    personaSummary: z.string().trim().min(1).max(300).nullable(),
    modelUrl: z
      .string()
      .min(1)
      .max(2_000)
      .refine((value) => value.startsWith('agent2live-model://'), {
        message: 'model URL must use the controlled model protocol'
      }),
    window: petWindowConfigSchema,
    motionMap: motionMapSchema,
    modelError: z
      .object({ code: z.string().min(1).max(80) })
      .strict()
      .nullable()
  })
  .strict()

export type PetRuntimeDto = z.infer<typeof petRuntimeDtoSchema>
