import { z } from 'zod'

/** sidecar 地址、鉴权 token 与进程 id：地址限定本机回环，token 至少 32 字符。 */
export const localServiceInfoSchema = z.object({
  baseUrl: z.string().regex(/^http:\/\/127\.0\.0\.1:\d+$/),
  token: z.string().min(32),
  pid: z.number().int().positive()
})

/** 写入 endpoint.json 的完整结构：在连接信息之上追加 schema 版本与启动时间。 */
export const localServiceEndpointFileSchema = localServiceInfoSchema
  .extend({
    schemaVersion: z.literal('endpoint/1'),
    startedAt: z.string().min(1)
  })
  .strict()

export type LocalServiceInfo = z.infer<typeof localServiceInfoSchema>
export type LocalServiceEndpointFile = z.infer<typeof localServiceEndpointFileSchema>

/** 解析并校验 endpoint 文件内容，格式不符直接抛出，避免用错误地址连接 sidecar。 */
export function parseLocalServiceEndpoint(value: unknown): LocalServiceEndpointFile {
  return localServiceEndpointFileSchema.parse(value)
}
