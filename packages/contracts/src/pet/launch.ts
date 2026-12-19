import { z } from 'zod'
import { petDtoSchema } from './pet'

const idSchema = z.string().min(1).max(64)

const timestampSchema = z.number().int().nonnegative()

/** 启动握手状态：pending 等待渲染进程确认模型空闲，committed 表示桌宠已可运行。 */
export const PET_LAUNCH_STATUSES = ['pending', 'committed', 'failed', 'expired'] as const

export const petLaunchStatusSchema = z.enum(PET_LAUNCH_STATUSES)

export type PetLaunchStatus = z.infer<typeof petLaunchStatusSchema>

/**
 * 一次桌宠启动的记录。
 * artifactId 与 bindingId 固定本次运行所用的模型和人设绑定；expiresAt 到期后 pending 记录转为过期。
 */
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

/**
 * 提交启动请求：渲染进程须回传 artifactHash 供服务端核对模型未被替换，
 * idleReady 只能为 true，表示模型已加载且进入空闲态。
 */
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

/** 模型更新在未启用桌宠上直接生效，在运行中的桌宠上通过 launch 先加载再提交。 */
export const petModelUpdateStartResultSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('applied'),
      pet: petDtoSchema
    })
    .strict(),
  z
    .object({
      kind: z.literal('launch'),
      launchId: idSchema,
      expiresAt: timestampSchema
    })
    .strict()
])

export type PetModelUpdateStartResult = z.infer<typeof petModelUpdateStartResultSchema>
