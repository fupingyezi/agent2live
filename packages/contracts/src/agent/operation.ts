import { z } from 'zod'

/** 操作类型：delegate 表示派发子 run，other 兜底尚未归类的操作。 */
export const agentOperationKindSchema = z.enum([
  'read',
  'edit',
  'delete',
  'move',
  'search',
  'execute',
  'think',
  'fetch',
  'delegate',
  'other'
])

/** 操作状态：等待类与执行类分开，终态之后不再推进。 */
export const agentOperationStatusSchema = z.enum([
  'streaming-input',
  'pending',
  'running',
  'waiting-approval',
  'waiting-user',
  'completed',
  'failed',
  'cancelled'
])

/** 操作正文的判别联合：image 与 file 的 assetId 为 null 表示资源尚未落库。 */
export const agentOperationContentSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('text'),
      text: z.string(),
      format: z.enum(['plain', 'markdown'])
    })
    .strict(),
  z
    .object({
      type: z.literal('terminal'),
      command: z.string(),
      output: z.string().nullable(),
      exitCode: z.number().int().nullable()
    })
    .strict(),
  z
    .object({
      type: z.literal('code'),
      filename: z.string().nullable(),
      language: z.string().nullable(),
      text: z.string().nullable(),
      showSource: z.boolean()
    })
    .strict(),
  z
    .object({
      type: z.literal('diff'),
      path: z.string(),
      oldText: z.string().nullable(),
      newText: z.string()
    })
    .strict(),
  z
    .object({
      type: z.literal('image'),
      assetId: z.string().nullable(),
      mimeType: z.string().nullable(),
      filename: z.string().nullable()
    })
    .strict(),
  z
    .object({
      type: z.literal('file'),
      assetId: z.string().nullable(),
      mimeType: z.string().nullable(),
      filename: z.string().nullable()
    })
    .strict()
])

/** 代码位置：行列可为 null，表示只定位到文件。 */
export const agentOperationLocationSchema = z
  .object({
    path: z.string(),
    line: z.number().int().nonnegative().nullable(),
    column: z.number().int().nonnegative().nullable()
  })
  .strict()

/** 操作面板 DTO：revision 随每次更新递增，前端据此丢弃过期投影。 */
export const agentOperationDtoSchema = z
  .object({
    id: z.string().min(1).max(128),
    runId: z.string().min(1).max(64),
    turnIndex: z.number().int().nonnegative(),
    stepIndex: z.number().int().nonnegative(),
    parentOperationId: z.string().min(1).max(128).nullable(),
    kind: agentOperationKindSchema,
    status: agentOperationStatusSchema,
    title: z.string().min(1).max(200),
    subtitle: z.string().max(400).nullable(),
    content: z.array(agentOperationContentSchema).max(64),
    locations: z.array(agentOperationLocationSchema).max(64),
    revision: z.number().int().nonnegative(),
    startedAt: z.number().int().nonnegative().nullable(),
    endedAt: z.number().int().nonnegative().nullable(),
    errorCode: z.string().min(1).max(128).nullable()
  })
  .strict()

export type AgentOperationDto = z.infer<typeof agentOperationDtoSchema>
export type AgentOperationContentDto = z.infer<typeof agentOperationContentSchema>
export type AgentOperationKindDto = z.infer<typeof agentOperationKindSchema>
export type AgentOperationStatusDto = z.infer<typeof agentOperationStatusSchema>
