import { z } from 'zod'

export const FACIAL_PART_GROUP_IDS = ['eyes.left', 'eyes.right', 'eyes.shared', 'mouth'] as const

export type FacialPartGroupId = (typeof FACIAL_PART_GROUP_IDS)[number]

export const facialPartGroupIdSchema = z.enum(FACIAL_PART_GROUP_IDS)

export const FACIAL_PART_BLOCKER_CODES = [
  'EYES_MISSING',
  'MOUTH_MISSING',
  'FACE_BAKED',
  'LAYER_CONFLICT',
  'COVERAGE_HOLE',
  'UNRESOLVED_OVERLAP',
  'SHARED_EYE_LAYER',
  'CONFIRMATION_INVALID'
] as const

export type FacialPartBlockerCode = (typeof FACIAL_PART_BLOCKER_CODES)[number]

const partLayerIdSchema = z.string().min(1).max(64)

const partBboxSchema = z.tuple([z.number().int(), z.number().int(), z.number().int(), z.number().int()])

const hashSchema = z.string().regex(/^[0-9a-f]{64}$/)

export const facialPartBlockerSchema = z
  .object({
    code: z.enum(FACIAL_PART_BLOCKER_CODES),
    layerIds: z.array(partLayerIdSchema).max(256),
    groupIds: z.array(facialPartGroupIdSchema).max(FACIAL_PART_GROUP_IDS.length),
    message: z.string().min(1).max(300)
  })
  .strict()

export type FacialPartBlocker = z.infer<typeof facialPartBlockerSchema>

export const facialPartGroupSchema = z
  .object({
    id: facialPartGroupIdSchema,
    replaceIds: z.array(partLayerIdSchema).max(256),
    protectedIds: z.array(partLayerIdSchema).max(256),
    unresolvedIds: z.array(partLayerIdSchema).max(256),
    evidence: z.array(z.string().min(1).max(200)).max(64),
    confirmedSource: z.enum(['auto', 'user']),
    fingerprint: hashSchema,
    bbox: partBboxSchema.nullable()
  })
  .strict()

export type FacialPartGroup = z.infer<typeof facialPartGroupSchema>

export const facialPartInventorySchema = z
  .object({
    schemaVersion: z.literal('live2d-facial-parts/1'),
    baseFingerprint: hashSchema,
    groups: z.array(facialPartGroupSchema).length(FACIAL_PART_GROUP_IDS.length),
    protectedIds: z.array(partLayerIdSchema).max(256),
    unresolvedIds: z.array(partLayerIdSchema).max(256),
    blockers: z.array(facialPartBlockerSchema).max(64)
  })
  .strict()

export type FacialPartInventory = z.infer<typeof facialPartInventorySchema>

/** 用户确认或修正的部件归组；只覆盖 replaceIds，保护与未决集合默认沿用自动结果。 */
export const facialPartGroupConfirmationSchema = z
  .object({
    id: facialPartGroupIdSchema,
    replaceIds: z.array(partLayerIdSchema).max(256)
  })
  .strict()

export type FacialPartGroupConfirmation = z.infer<typeof facialPartGroupConfirmationSchema>

export const facialPartConfirmationSchema = z
  .object({
    groups: z.array(facialPartGroupConfirmationSchema).max(FACIAL_PART_GROUP_IDS.length),
    protectedIds: z.array(partLayerIdSchema).max(256).optional(),
    unresolvedIds: z.array(partLayerIdSchema).max(256).optional()
  })
  .strict()

export type FacialPartConfirmation = z.infer<typeof facialPartConfirmationSchema>

export const saveFacialPartsInputSchema = z
  .object({
    groups: z.array(facialPartGroupConfirmationSchema).max(FACIAL_PART_GROUP_IDS.length),
    protectedIds: z.array(partLayerIdSchema).max(256).optional(),
    unresolvedIds: z.array(partLayerIdSchema).max(256).optional(),
    expectedFingerprint: hashSchema.optional()
  })
  .strict()

export type SaveFacialPartsInput = z.infer<typeof saveFacialPartsInputSchema>
