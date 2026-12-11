import { z } from 'zod'

const customToolIdSchema = z.string().regex(/^[a-z][a-z0-9-]{1,63}$/)
const versionSchema = z.string().regex(/^\d+\.\d+\.\d+$/)
const secretRefSchema = z.string().regex(/^secret:[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/)

export const customToolSideEffectSchema = z.enum([
  'read',
  'proposal',
  'workspace-write',
  'external'
])

export const customToolManifestSchema = z
  .object({
    schemaVersion: z.literal('custom-tool/1'),
    id: customToolIdSchema,
    version: versionSchema,
    name: z.string().trim().min(1).max(200),
    description: z.string().trim().min(1).max(4000),
    inputSchema: z
      .record(z.unknown())
      .refine((value) => value['type'] === 'object', 'input schema must describe an object'),
    execution: z
      .object({
        kind: z.literal('http'),
        method: z.enum(['GET', 'POST']),
        url: z
          .string()
          .url()
          .refine((value) => {
            const protocol = new URL(value).protocol
            return protocol === 'https:' || protocol === 'http:'
          }, 'URL must use HTTP or HTTPS'),
        headers: z.record(secretRefSchema).default({}),
        timeoutMs: z.number().int().positive().max(600_000).default(30_000)
      })
      .strict(),
    sideEffect: customToolSideEffectSchema,
    approval: z.enum(['never', 'policy', 'always'])
  })
  .strict()

export type CustomToolManifest = z.infer<typeof customToolManifestSchema>
