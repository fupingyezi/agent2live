import { z } from 'zod'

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

export const agentOperationLocationSchema = z
  .object({
    path: z.string(),
    line: z.number().int().nonnegative().nullable(),
    column: z.number().int().nonnegative().nullable()
  })
  .strict()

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
