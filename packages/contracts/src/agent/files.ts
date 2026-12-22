import { z } from 'zod'
import { agentScopeSchema } from './agent'

/** 会话限定在发起助手与所属工作区，只有提示词助手允许明确选择整个立绘项目。 */
export const fileGrantTargetSchema = z.union([
  z
    .object({
      definitionId: z.enum(['pet.direct_chat', 'agent.debug.chat']),
      sessionId: z.string().min(1).max(64),
      scope: agentScopeSchema
    })
    .strict(),
  z
    .object({
      definitionId: z.literal('artwork.prompt.suggestion'),
      sessionId: z.null(),
      scope: z.object({ kind: z.literal('artProject'), id: z.string().min(1).max(64) }).strict()
    })
    .strict()
])

export type FileGrantTarget = z.infer<typeof fileGrantTargetSchema>

export const fileRootSchema = z
  .object({ rootId: z.string().uuid(), name: z.string().min(1).max(255) })
  .strict()

export type FileRoot = z.infer<typeof fileRootSchema>

export const fileSourceSchema = fileRootSchema.extend({
  path: z.string().min(1).max(1024),
  line: z.number().int().positive()
})

export type FileSource = z.infer<typeof fileSourceSchema>

export interface FileGrantCatalog {
  targets: { target: FileGrantTarget; label: string }[]
  grants: (FileRoot & { target: FileGrantTarget })[]
}

export const fileGrantParamsSchema = fileRootSchema.pick({ rootId: true })

const path = z.string().max(1024)

const cursor = z
  .string()
  .regex(/^[0-9]{1,6}$/)
  .optional()

export const filesListInputSchema = z
  .object({
    rootId: z.string().uuid().optional(),
    path: path.optional(),
    cursor
  })
  .strict()

export const filesReadInputSchema = fileGrantParamsSchema.extend({
  path: path.min(1),
  startLine: z.number().int().positive().max(1048576).optional(),
  lineCount: z.number().int().positive().max(200).optional()
})

export const filesSearchInputSchema = fileGrantParamsSchema.extend({
  query: z.string().min(1).max(128),
  cursor
})

const page = fileGrantParamsSchema.extend({ truncated: z.boolean(), cursor: z.string().nullable() })

const line = z.object({ line: z.number().int().positive(), text: z.string() }).strict()

export const filesListOutputSchema = z.union([
  z.object({ roots: z.array(fileRootSchema) }).strict(),
  page.extend({ items: z.array(z.object({ path, kind: z.enum(['file', 'directory']) }).strict()) })
])

export const filesReadOutputSchema = fileGrantParamsSchema.extend({
  path,
  lines: z.array(line),
  truncated: z.boolean()
})

export const filesSearchOutputSchema = page.extend({
  items: z.array(line.extend({ path }))
})
