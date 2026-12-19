import { z } from 'zod'

const entityIdSchema = z.string().min(1).max(64)

const coordinateSchema = z.number().int().min(-1_000_000).max(1_000_000)

const timestampSchema = z.number().int().nonnegative()

const rowVersionSchema = z.number().int().positive()

const petNameSchema = z.string().trim().min(1).max(100)

const motionMapSchema = z.record(z.string().min(1).max(64), z.string().min(1).max(200))

/**
 * 桌宠窗口配置。
 * 坐标限制在 ±1,000,000，缩放限 0.5 到 2；displayId 取 -1 表示跟随系统当前显示器。
 * clickThrough 决定窗口是否穿透鼠标事件，切换后需同步到底层窗口。
 */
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

/**
 * 桌宠实体 DTO。
 * activeModelId 指向当前生效的模型产物；avatarAssetId 为 null 时没有头像。
 * rowVersion 随每次写入递增，更新需携带预期版本，避免并发覆盖窗口位置等配置。
 */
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

/** 可作为桌宠来源的模型：每个来源立绘线只出现一次，available 为 false 时不能用于新建桌宠。 */
export const petEligibleModelDtoSchema = z
  .object({
    modelId: entityIdSchema,
    characterId: entityIdSchema,
    characterName: petNameSchema,
    title: z.string().trim().min(1).max(100),
    artVersionNumber: z.number().int().positive(),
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

export const createPetFromModelInputSchema = z
  .object({
    characterId: entityIdSchema,
    modelId: entityIdSchema,
    name: petNameSchema.optional()
  })
  .strict()

export type CreatePetFromModelInput = z.infer<typeof createPetFromModelInputSchema>

export const createPetFromImportInputSchema = z
  .object({
    importId: entityIdSchema,
    characterId: entityIdSchema.optional(),
    name: petNameSchema.optional()
  })
  .strict()

export type CreatePetFromImportInput = z.infer<typeof createPetFromImportInputSchema>

/** 新建桌宠的来源二选一：live2d 来自来源立绘线，import 来自外部模型导入。 */
export const createPetInputSchema = z.discriminatedUnion('source', [
  createPetFromModelInputSchema.extend({ source: z.literal('live2d') }).strict(),
  createPetFromImportInputSchema.extend({ source: z.literal('import') }).strict()
])

export type CreatePetInput = z.infer<typeof createPetInputSchema>

/** 桌宠补丁：至少包含名称或窗口配置之一，空补丁被拒绝。 */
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

/**
 * 桌宠运行态 DTO，由启动握手返回给渲染进程。
 * modelUrl 只接受 agent2live-model:// 受控协议，不接受任意外部地址。
 * modelError 非空表示模型加载失败，此时桌宠以降级状态展示。
 */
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
      .nullable(),
    updateAvailable: z.boolean()
  })
  .strict()

export type PetRuntimeDto = z.infer<typeof petRuntimeDtoSchema>
