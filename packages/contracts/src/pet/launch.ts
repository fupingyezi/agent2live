import { z } from 'zod'

const idSchema = z.string().min(1).max(64)

const timestampSchema = z.number().int().nonnegative()

export const PET_LAUNCH_STATUSES = ['pending', 'committed', 'failed', 'expired'] as const

export const petLaunchStatusSchema = z.enum(PET_LAUNCH_STATUSES)

export type PetLaunchStatus = z.infer<typeof petLaunchStatusSchema>

export const petLaunchDtoSchema = z
  .object({
    id: idSchema,
    petId: idSchema,
    artifactId: idSchema,
    bindingId: idSchema,
    status: petLaunchStatusSchema,
    errorCode: z.string().min(1).max(80).nullable(),
    expiresAt: timestampSchema,
    createdAt: timestampSchema,
    finishedAt: timestampSchema.nullable()
  })
  .strict()

export type PetLaunchDto = z.infer<typeof petLaunchDtoSchema>

export const petLaunchStartResultSchema = z
  .object({
    launchId: idSchema,
    expiresAt: timestampSchema
  })
  .strict()

export type PetLaunchStartResult = z.infer<typeof petLaunchStartResultSchema>

export const commitPetLaunchInputSchema = z
  .object({
    artifactHash: z.string().regex(/^[0-9a-f]{64}$/),
    idleReady: z.literal(true)
  })
  .strict()

export type CommitPetLaunchInput = z.infer<typeof commitPetLaunchInputSchema>

export const failPetLaunchInputSchema = z
  .object({
    errorCode: z.string().min(1).max(80)
  })
  .strict()

export type FailPetLaunchInput = z.infer<typeof failPetLaunchInputSchema>
