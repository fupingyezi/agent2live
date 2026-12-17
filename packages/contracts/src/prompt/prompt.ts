import { z } from 'zod'
import type { RefinementCtx } from 'zod'

/** 正向提示词的固定分区；negative 分区只用于 negativeBlocks。 */
export const PROMPT_CATEGORIES = [
  'subject',
  'face',
  'hair',
  'outfit',
  'pose',
  'composition',
  'style',
  'lighting',
  'background',
  'safety',
  'negative',
  'other'
] as const

/** 提示词条目的来源，用于区分用户输入与模型/模板产出。 */
export const PROMPT_SOURCES = [
  'user',
  'vision-model',
  'template',
  'ai-suggestion',
  'import',
  'character-brief'
] as const

/** 素材在提示词中的用途，决定其在生成时的注入方式。 */
export const MATERIAL_ROLES = [
  'identity_reference',
  'style_reference',
  'outfit_reference',
  'color_reference',
  'background_reference',
  'pose_reference',
  'sketch',
  'texture',
  'other'
] as const

/** 需求强度：avoid 只能落在负向分区，正向分区最多取 prefer。 */
export const REQUIREMENT_STRENGTHS = ['must', 'prefer', 'avoid'] as const

export const promptCategorySchema = z.enum(PROMPT_CATEGORIES)
export const promptSourceSchema = z.enum(PROMPT_SOURCES)
export const materialRoleSchema = z.enum(MATERIAL_ROLES)
export const requirementStrengthSchema = z.enum(REQUIREMENT_STRENGTHS)

export type MaterialRole = z.infer<typeof materialRoleSchema>

const idSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/)
const assetIdSchema = z.string().regex(/^ast_[0-9A-HJKMNP-TV-Z]{26}$/)
const hashSchema = z.string().regex(/^[0-9a-f]{64}$/)

export const promptRequirementSchema = z
  .object({
    id: z.string().min(1).max(80),
    text: z.string().trim().min(1).max(500),
    strength: requirementStrengthSchema
  })
  .strict()

export const promptMaterialRefSchema = z
  .object({
    assetId: assetIdSchema,
    role: materialRoleSchema,
    note: z.string().max(1000).default(''),
    weight: z.number().min(0.1).max(2).default(1),
    locked: z.boolean().default(false)
  })
  .strict()

export const promptEvidenceSchema = z
  .object({
    assetId: assetIdSchema,
    region: z
      .object({
        x: z.number().nonnegative(),
        y: z.number().nonnegative(),
        width: z.number().positive(),
        height: z.number().positive()
      })
      .strict()
      .optional()
  })
  .strict()

/** 单个提示词块：locked 块只能由用户改动，AI 建议不得覆盖。 */
export const promptBlockSchema = z
  .object({
    id: idSchema,
    category: promptCategorySchema,
    label: z.string().trim().min(1).max(100),
    text: z.string().trim().min(1).max(4000),
    weight: z.number().min(0.1).max(2),
    locked: z.boolean(),
    strength: requirementStrengthSchema.optional(),
    confidence: z.number().min(0).max(1),
    // 可省略字段用 schema 默认值表达，契约本身允许缺省；语义上必须由模型判断的字段仍必填。
    evidence: z.array(promptEvidenceSchema).max(20).default([]),
    source: promptSourceSchema,
    priority: z.number().int().min(-1000).max(1000).default(0),
    requirementRefs: z.array(z.string().min(1).max(80)).max(50).default([]),
    materialRefs: z.array(assetIdSchema).max(20).default([])
  })
  .strict()

export const promptConstraintsSchema = z
  .object({
    canvas: z
      .object({
        width: z.number().int().min(256).max(8192),
        height: z.number().int().min(256).max(8192)
      })
      .strict(),
    background: z.enum(['transparent', 'solid', 'scene', 'unspecified']),
    aspect: z.enum(['portrait', 'square', 'landscape'])
  })
  .strict()

const promptSpecShape = {
  schemaVersion: z.literal('prompt-spec/2'),
  fullPrompt: z.string().trim().max(20_000).default(''),
  lockAll: z.boolean(),
  sourceRequirements: z.array(promptRequirementSchema).max(200),
  materialRefs: z.array(promptMaterialRefSchema).max(14),
  blocks: z.array(promptBlockSchema).max(200),
  negativeBlocks: z.array(promptBlockSchema).max(50),
  constraints: promptConstraintsSchema
}

const promptSpecCoreObjectSchema = z.object(promptSpecShape).strict()

/** 跨字段校验：块 id 唯一、引用必须存在，且正向/负向分区与需求强度一致。 */
function refinePromptSpecCore(value: z.infer<typeof promptSpecCoreObjectSchema>, ctx: RefinementCtx): void {
  const ids = new Set<string>()
  for (const block of [...value.blocks, ...value.negativeBlocks]) {
    if (ids.has(block.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'duplicate block id',
        path: ['blocks']
      })
    }
    ids.add(block.id)
  }
  const requirements = new Map(value.sourceRequirements.map((requirement) => [requirement.id, requirement]))
  const assets = new Set(value.materialRefs.map((material) => material.assetId))
  for (const block of value.blocks) {
    if (block.strength === 'avoid') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'positive block cannot use avoid strength',
        path: ['blocks', block.id]
      })
    }
    for (const ref of block.requirementRefs) {
      const requirement = requirements.get(ref)
      if (!requirement) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'unknown requirement ref',
          path: ['blocks', block.id]
        })
      } else if (requirement.strength === 'avoid') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'avoid requirement must be on a negative block',
          path: ['blocks', block.id]
        })
      }
    }
    for (const assetId of block.materialRefs) {
      if (!assets.has(assetId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'unknown material ref',
          path: ['blocks', block.id]
        })
      }
    }
  }
  for (const block of value.negativeBlocks) {
    for (const ref of block.requirementRefs) {
      const requirement = requirements.get(ref)
      if (!requirement) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'unknown requirement ref',
          path: ['negativeBlocks', block.id]
        })
      } else if (requirement.strength !== 'avoid') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'negative block may only cite avoid requirements',
          path: ['negativeBlocks', block.id]
        })
      }
    }
    for (const assetId of block.materialRefs) {
      if (!assets.has(assetId)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'unknown material ref',
          path: ['negativeBlocks', block.id]
        })
      }
    }
  }
}

export const promptSpecCoreSchema = promptSpecCoreObjectSchema.superRefine(refinePromptSpecCore)

/** 提示词规格正文：在核心字段之上携带版本与来源关联，用于草稿和版本落库。 */
export const promptSpecSchema = z
  .object({
    ...promptSpecShape,
    promptVersionId: z.string().max(64).optional(),
    artProjectId: z.string().max(64).optional(),
    characterId: z.string().max(64).optional(),
    parentVersionId: z.string().max(64).nullable().optional(),
    inputSubmissionId: z.string().max(64).optional(),
    characterBriefVersionId: z
      .string()
      .regex(/^cbv_[0-9A-HJKMNP-TV-Z]{26}$/)
      .nullable()
      .optional(),
    contentHash: hashSchema.optional()
  })
  .strict()
  .superRefine(refinePromptSpecCore)

export type PromptSpecV2 = z.infer<typeof promptSpecSchema>
export type PromptSpecCore = z.infer<typeof promptSpecCoreSchema>
export type PromptBlock = z.infer<typeof promptBlockSchema>
export type PromptRequirement = z.infer<typeof promptRequirementSchema>
export type PromptMaterialRef = z.infer<typeof promptMaterialRefSchema>

export type RequirementStrength = (typeof REQUIREMENT_STRENGTHS)[number]

/** 负向块恒为 avoid；正向块只保留 must，其余降为 prefer。 */
export function effectiveBlockStrength(
  block: Pick<PromptBlock, 'strength'>,
  negative: boolean
): RequirementStrength {
  if (negative) return 'avoid'
  return block.strength === 'must' ? 'must' : 'prefer'
}

/** AI 建议的操作集：add 不得新增锁定块，replace/setWeight 前后相同视为无效操作。 */
export const promptOperationSchema = z
  .discriminatedUnion('op', [
    z
      .object({
        op: z.literal('replace'),
        blockId: idSchema,
        before: z.string().max(4000),
        after: z.string().trim().min(1).max(4000),
        reason: z.string().max(500).optional()
      })
      .strict(),
    z
      .object({
        op: z.literal('setWeight'),
        blockId: idSchema,
        before: z.number().min(0.1).max(2),
        after: z.number().min(0.1).max(2),
        reason: z.string().max(500).optional()
      })
      .strict(),
    z
      .object({
        op: z.literal('add'),
        block: promptBlockSchema.refine((block) => !block.locked, {
          message: 'AI cannot add a locked block'
        })
      })
      .strict(),
    z
      .object({
        op: z.literal('remove'),
        blockId: idSchema,
        before: z.string().max(4000),
        reason: z.string().max(500).optional()
      })
      .strict()
  ])
  .superRefine((operation, ctx) => {
    const changed =
      (operation.op === 'replace' || operation.op === 'setWeight') && operation.before === operation.after
    if (changed) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'no-op operation is not allowed',
        path: []
      })
    }
  })

/** 建议输出只携带操作列表，应用前须经用户确认。 */
export const promptSuggestionOutputSchema = z
  .object({
    operations: z.array(promptOperationSchema).max(20),
    warnings: z.array(z.string().max(500)).max(20).default([])
  })
  .strict()

export type PromptSuggestionOutput = z.infer<typeof promptSuggestionOutputSchema>
export type PromptOperation = z.infer<typeof promptOperationSchema>

/** 反向解析输出：块必须来自视觉模型且未锁定，负向分区与 negative 类目一一对应。 */
export const promptReverseOutputSchema = z
  .object({
    blocks: z.array(promptBlockSchema).min(1).max(200),
    negativeBlocks: z.array(promptBlockSchema).max(50).default([]),
    warnings: z.array(z.string().max(500)).max(20).default([])
  })
  .strict()
  .superRefine((value, ctx) => {
    for (const [index, block] of value.blocks.entries()) {
      if (block.source !== 'vision-model') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['blocks', index, 'source'],
          message: 'reverse blocks must be vision-model sourced'
        })
      }
      if (block.locked) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['blocks', index, 'locked'],
          message: 'reverse output cannot lock blocks'
        })
      }
      if (block.category === 'negative') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['blocks', index, 'category'],
          message: 'negative category belongs to negativeBlocks'
        })
      }
    }
    for (const [index, block] of value.negativeBlocks.entries()) {
      if (block.source !== 'vision-model') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['negativeBlocks', index, 'source'],
          message: 'reverse blocks must be vision-model sourced'
        })
      }
      if (block.locked) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['negativeBlocks', index, 'locked'],
          message: 'reverse output cannot lock blocks'
        })
      }
      if (block.category !== 'negative') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['negativeBlocks', index, 'category'],
          message: 'negativeBlocks must use negative category'
        })
      }
    }
  })

export type PromptReverseOutput = z.infer<typeof promptReverseOutputSchema>

export const savePromptDraftInputSchema = z
  .object({
    state: promptSpecSchema
  })
  .strict()

/** 图片尺寸接受预设档位或 WxH，宽高各三位或四位数字。 */
export const imageSizeSchema = z.string().regex(/^(1K|1\.5K|2K|3K|4K|\d{3,4}x\d{3,4})$/)

export const providerCapabilitiesSchema = z
  .object({
    schemaVersion: z.literal('provider-capabilities/1'),
    chat: z
      .object({
        maxImages: z.number().int().min(0).max(32),
        maxPromptChars: z.number().int().min(1000).max(1_000_000),
        supportsVision: z.boolean(),
        supportsStructuredOutputs: z.boolean().optional(),
        supportsPromptCache: z.boolean().optional(),
        maxOutputTokens: z.number().int().positive().max(1_000_000).optional(),
        /** 模型上下文窗口（输入 + 输出 token）；来源于官方模型目录或 /models 响应。 */
        contextWindowTokens: z.number().int().positive().max(10_000_000).optional(),
        /** Provider 服务端上下文管理能力；未声明按不支持处理并退回本地压缩。 */
        supportsContextManagement: z
          .object({
            toolResultClearing: z.boolean().optional(),
            cacheFriendly: z.boolean().optional()
          })
          .strict()
          .optional()
      })
      .strict()
      .optional(),
    image: z
      .object({
        maxReferenceImages: z.number().int().min(0).max(32),
        maxPromptChars: z.number().int().min(1000).max(1_000_000),
        supportsNegativePrompt: z.boolean(),
        supportsWeightSyntax: z.boolean(),
        supportsSeed: z.boolean(),
        maxCount: z.number().int().min(1).max(15),
        sizes: z.array(imageSizeSchema).min(1).max(64)
      })
      .strict()
      .optional()
  })
  .strict()
  .refine((value) => Boolean(value.chat || value.image), {
    message: 'at least one capability profile is required'
  })

export type ProviderCapabilities = z.infer<typeof providerCapabilitiesSchema>
export type ImageCapabilityProfile = NonNullable<ProviderCapabilities['image']>

export { hashSchema }
