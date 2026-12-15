import { z } from 'zod'

/** 工具 id 以小写字母开头，只含小写字母、数字与连字符，长度 2 到 64。 */
const customToolIdSchema = z.string().regex(/^[a-z][a-z0-9-]{1,63}$/)
/** 工具版本采用三段语义化版本。 */
const versionSchema = z.string().regex(/^\d+\.\d+\.\d+$/)
/** 请求头只接受密钥引用，明文密钥不进入清单。 */
const secretRefSchema = z.string().regex(/^secret:[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/)

export const customToolSideEffectSchema = z.enum(['read', 'proposal', 'workspace-write', 'external'])

/** 用户自定义 HTTP 工具的声明式清单：inputSchema 必须是对象，headers 只放密钥引用，超时上限 10 分钟。 */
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
