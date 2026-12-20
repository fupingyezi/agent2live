import { z } from 'zod'

/**
 * MCP 工具名固定为 mcp.<serverId>.<externalToolName>@<schemaMajor>。
 * serverId 限定小写标识符，工具名保留宿主原拼写，schemaMajor 只接受纯数字，
 * 名字本身即注册键，任何宽松字符都会造成与内置工具的歧义。
 */
export const MCP_TOOL_NAME = /^mcp\.[a-z][a-z0-9-]{1,31}\.[A-Za-z][A-Za-z0-9_-]{0,63}@\d+$/

/** serverId 同时用作配置键与工具名中段，限定短小写标识符避免分隔符冲突。 */
export const mcpServerIdSchema = z.string().regex(/^[a-z][a-z0-9-]{1,31}$/)

export type McpServerId = z.infer<typeof mcpServerIdSchema>

export const toolServerDtoSchema = z
  .object({
    id: z.string().min(1).max(32),
    kind: z.enum(['mcp-stdio', 'mcp-http', 'mcp-sse']),
    status: z.enum(['healthy', 'unavailable']),
    toolCount: z.number().int().nonnegative(),
    createdAt: z.number().int().nonnegative()
  })
  .strict()

export type ToolServerDto = z.infer<typeof toolServerDtoSchema>

/**
 * 外部运行的终态摘要，与 external_agent.summary chunk 的内联形状一致。
 * 只承载可审计的结果指纹，外部运行器的内部调用与完整输出不进入该结构。
 */
export const externalRunSummarySchema = z
  .object({
    externalRunId: z.string().min(1).max(128),
    status: z.enum(['completed', 'failed', 'cancelled', 'unknown_outcome']),
    outputHash: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .nullable(),
    durationMs: z.number().int().nonnegative(),
    audit: z.literal('summary_only').optional()
  })
  .strict()

export type ExternalRunSummary = z.infer<typeof externalRunSummarySchema>
