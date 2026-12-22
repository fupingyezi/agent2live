import { z } from 'zod'

export const webSourceSchema = z
  .object({
    sourceId: z.string().min(1).max(80),
    title: z.string().min(1).max(180),
    url: z.string().url().max(2048).startsWith('https://'),
    summary: z.string().max(480),
    retrievedAt: z.number().int().nonnegative()
  })
  .strict()

export type WebSource = z.infer<typeof webSourceSchema>

const webBindingSchema = z
  .object({
    modelName: z.string().min(1).max(128),
    schemaHash: z.string().regex(/^[a-f0-9]{64}$/),
    serverHash: z.string().regex(/^[a-f0-9]{64}$/)
  })
  .strict()

export const webConfigurationSchema = z.union([
  webBindingSchema.extend({ action: z.enum(['approve', 'bind']) }),
  z.object({ action: z.literal('unbind') }).strict()
])

export type WebConfiguration = z.infer<typeof webConfigurationSchema>

export type WebCandidate = z.infer<typeof webBindingSchema> & {
  serverId: string
  toolName: string
  approved: boolean
}

export interface WebSettings {
  selected: string | null
  available: boolean
  candidates: WebCandidate[]
}
