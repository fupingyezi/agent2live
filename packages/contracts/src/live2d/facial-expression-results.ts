import { z } from 'zod'
import { FACIAL_EXPRESSION_PLAN_SOURCES, FACIAL_EXPRESSION_ACTION_SCOPES } from './facial-expression-plan'
import { facialPartInventorySchema } from './facial-expression-parts'

export const FACIAL_EXPRESSION_RESULT_STATUSES = [
  'pending',
  'running',
  'present',
  'reused',
  'needs_confirmation',
  'needs_repair',
  'unauthorized',
  'failed',
  'skipped'
] as const

export type FacialExpressionResultStatus = (typeof FACIAL_EXPRESSION_RESULT_STATUSES)[number]

export const FACIAL_EXPRESSION_RESULT_STAGES = [
  'planning',
  'material',
  'generation',
  'validation',
  'preview',
  'write',
  'completed'
] as const

export type FacialExpressionResultStage = (typeof FACIAL_EXPRESSION_RESULT_STAGES)[number]

export const FACIAL_EXPRESSION_RESULT_MATERIAL_SOURCES = [
  'none',
  'reference',
  'generated',
  'reused',
  'base'
] as const

export type FacialExpressionResultMaterialSource = (typeof FACIAL_EXPRESSION_RESULT_MATERIAL_SOURCES)[number]

const resultIdSchema = z.string().min(1).max(64)

const resultReasonSchema = z.string().min(1).max(500)

export const live2dFacialExpressionResultSchema = z
  .object({
    id: resultIdSchema,
    agentRunId: resultIdSchema,
    documentId: resultIdSchema,
    actionKey: z.string().min(1).max(64),
    label: z.string().min(1).max(80),
    scope: z.enum(FACIAL_EXPRESSION_ACTION_SCOPES),
    required: z.boolean(),
    order: z.number().int().nonnegative(),
    planVersion: z.string().min(1).max(64),
    source: z.enum(FACIAL_EXPRESSION_PLAN_SOURCES),
    status: z.enum(FACIAL_EXPRESSION_RESULT_STATUSES),
    stage: z.enum(FACIAL_EXPRESSION_RESULT_STAGES),
    reason: resultReasonSchema.nullable(),
    retryable: z.boolean(),
    candidateId: resultIdSchema.nullable(),
    materialSource: z.enum(FACIAL_EXPRESSION_RESULT_MATERIAL_SOURCES),
    evidence: z.record(z.string(), z.unknown()),
    dependencyFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative()
  })
  .strict()

export type Live2DFacialExpressionResultDto = z.infer<typeof live2dFacialExpressionResultSchema>

export const live2dFacialPartsViewSchema = z
  .object({
    parts: facialPartInventorySchema,
    saved: z.boolean(),
    rowVersion: z.number().int().positive().nullable()
  })
  .strict()

export type Live2DFacialPartsView = z.infer<typeof live2dFacialPartsViewSchema>
