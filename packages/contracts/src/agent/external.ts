import { z } from 'zod'

/**
 * MCP 工具名固定为 mcp.<sourceId>.<externalToolName>@<schemaMajor>。
 * sourceId 限定小写标识符，工具名保留宿主原拼写，schemaMajor 只接受纯数字，
 * 名字本身即注册键，任何宽松字符都会造成与内置工具的歧义。
 */
export const MCP_TOOL_NAME = /^mcp\.[a-z][a-z0-9-]{1,31}\.[A-Za-z][A-Za-z0-9_-]{0,63}@\d+$/

/** sourceId 同时用作配置键与工具名中段，限定短小写标识符避免分隔符冲突。 */
export const mcpSourceIdSchema = z.string().regex(/^[a-z][a-z0-9-]{1,31}$/)

export type McpSourceId = z.infer<typeof mcpSourceIdSchema>

export const toolSourceDtoSchema = z
  .object({
    id: z.string().min(1).max(32),
    kind: z.literal('mcp-stdio'),
    status: z.enum(['healthy', 'unavailable']),
    toolCount: z.number().int().nonnegative(),
    createdAt: z.number().int().nonnegative()
  })
  .strict()

export type ToolSourceDto = z.infer<typeof toolSourceDtoSchema>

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
    costUsd: z.number().nullable(),
    durationMs: z.number().int().nonnegative(),
    audit: z.literal('summary_only').optional()
  })
  .strict()

export type ExternalRunSummary = z.infer<typeof externalRunSummarySchema>
