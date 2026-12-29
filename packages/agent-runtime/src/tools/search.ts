import { z } from 'zod'
import { defineTool } from './definition'

export const TOOL_SEARCH_ID = 'agent.tool_search'

export const toolIdentitySchema = z
  .object({
    name: z.string(),
    version: z.string(),
    schemaHash: z.string()
  })
  .strict()

export type ToolIdentity = z.infer<typeof toolIdentitySchema>

const matchSchema = toolIdentitySchema.extend({
  description: z.string(),
  source: z.enum(['mcp', 'custom', 'extension'])
})

const resultSchema = z
  .object({
    matches: z.array(matchSchema).max(5),
    unavailable: z.array(z.string()).max(5),
    message: z.string()
  })
  .strict()

export type ToolSearchResult = z.infer<typeof resultSchema>

export function readToolSearchResult(value: unknown): ToolSearchResult | null {
  const parsed = z.object({ ok: z.literal(true), output: resultSchema }).safeParse(value)
  return parsed.success ? parsed.data.output : null
}

/** 搜索只查本 run 已批准但当前未装入的工具，不调用远端。 */
export function createToolSearch(search: (query: string) => ToolSearchResult) {
  return defineTool({
    id: TOOL_SEARCH_ID,
    version: '1.0.0',
    description:
      '搜索本次运行已授权但暂未装入的扩展工具。以工具名称或关键词查询，返回的 matches 下一步才可能调用；不可直接调用未装入的工具。',
    inputSchema: z.object({ query: z.string().trim().min(1).max(200) }).strict(),
    outputSchema: resultSchema,
    sideEffect: 'none',
    approval: 'never',
    concurrency: 'exclusive',
    timeoutMs: 1000,
    maxOutputBytes: 8192,
    ui: { pending: () => ({ kind: 'search', title: '查找扩展工具', subtitle: null, content: [] }) },
    execute: async ({ query }) => search(query)
  })
}
