import type Database from 'better-sqlite3'
import { z } from 'zod'
import {
  hashCanonical,
  type WebCandidate,
  type WebConfiguration,
  type WebSettings
} from '@agent2live/contracts'
import { AppError } from '../../platform/errors'
import { convertMcpInputSchema } from '../mcp/json-schema'
import { mcpContractHash, type ToolSourceService } from '../mcp/tool-server'
import { publicWebUrl } from './web-page'

export const searchInput = z
  .object({
    query: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .regex(/^[\p{L}\p{M}\p{N} .+#'’·-]+$/u),
    limit: z.number().int().min(1).max(5).optional(),
    locale: z
      .string()
      .regex(/^[a-z]{2,3}(?:-[a-zA-Z]{2,8})?$/)
      .optional()
  })
  .strict()

const item = z.object({
  title: z.string().trim().min(1),
  url: z.string().max(2048),
  summary: z.string().optional(),
  snippet: z.string().optional()
})

const items = z.array(item).max(100)

function results(content: unknown, limit: number) {
  try {
    const block = z
      .tuple([z.object({ type: z.literal('text'), text: z.string().max(131072) })])
      .safeParse(content)
    const body: unknown = block.success ? JSON.parse(block.data[0].text) : content
    const data = z.union([items, z.object({ results: items })]).parse(body)
    const rows = Array.isArray(data) ? data : data.results
    return rows.slice(0, limit).map((row) => {
      const url = publicWebUrl(row.url)
      if (!url || (row.summary === undefined && row.snippet === undefined)) throw new Error()
      return {
        title: row.title.slice(0, 180),
        url: url.href,
        summary: (row.summary ?? row.snippet ?? '').slice(0, 480)
      }
    })
  } catch {
    throw new AppError('TOOL_OUTPUT_INVALID', { detail: '搜索服务未返回有效的标题、HTTPS 地址和摘要。' })
  }
}

type Binding = Pick<WebCandidate, 'modelName' | 'schemaHash' | 'serverHash'>

interface EnabledServer {
  id: string
  transport: string
  config_json: string
  content_hash: string
}

function enabledServers(db: Database.Database) {
  const rows = db
    .prepare(
      `select s.id,s.transport,s.config_json,p.content_hash
    from mcp_servers s join pet_extension_settings p on p.extension_id=s.id
    where s.lifecycle='active' and s.source='custom' and s.connection_status='connected'
    and p.extension_kind='mcp' and p.version='' and p.enabled=1`
    )
    .all() as EnabledServer[]
  const servers = new Map<string, string>()
  for (const row of rows) {
    try {
      const hash = hashCanonical({ transport: row.transport, config: JSON.parse(row.config_json) })
      if (hash === row.content_hash) servers.set(row.id, hash)
    } catch {
      // 损坏的配置不属于可选来源。
    }
  }
  return servers
}

async function verify(source: ToolSourceService, candidate: WebCandidate) {
  const matches = (await source.listRemoteTools(candidate.serverId)).filter(
    (d) => d.name === candidate.toolName
  )
  if (matches.length !== 1 || mcpContractHash(matches[0]!) !== candidate.schemaHash)
    throw new AppError('TOOL_SCHEMA_CHANGED')
  const input = matches[0]!.inputSchema
  const schema = convertMcpInputSchema(input)
  const properties = z
    .object({ query: z.object({ type: z.literal('string') }), limit: z.unknown(), locale: z.unknown() })
    .safeParse(input.properties)
  if (!schema.ok || !properties.success || !schema.schema.safeParse({ query: 'keyword' }).success) {
    throw new AppError('TOOL_INPUT_INVALID', { detail: '搜索工具需支持只传入 query 字符串。' })
  }
  return { schema: schema.schema, properties: properties.data }
}

function catalog(db: Database.Database, source: ToolSourceService) {
  function binding() {
    return db
      .prepare(
        'select model_name as modelName, schema_hash as schemaHash, server_hash as serverHash from agent_web_binding'
      )
      .get() as Binding | undefined
  }

  function candidates(): WebCandidate[] {
    const servers = enabledServers(db)
    if (!servers.size) return []
    return source.listDefinitions().flatMap((tool) => {
      const serverHash = servers.get(tool.serverId)
      if (
        !serverHash ||
        tool.risk !== 'network' ||
        tool.status === 'disabled' ||
        !/search/i.test(tool.toolName)
      )
        return []
      return [
        {
          serverId: tool.serverId,
          toolName: tool.toolName,
          modelName: tool.modelName,
          schemaHash: tool.schemaHash,
          serverHash,
          approved: tool.status === 'approved' && tool.approvedSchemaHash === tool.schemaHash
        }
      ]
    })
  }

  function find(input: Binding, options = candidates()) {
    return options.find(
      (c) =>
        c.modelName === input.modelName &&
        c.schemaHash === input.schemaHash &&
        c.serverHash === input.serverHash
    )
  }

  function settings(): WebSettings {
    const selected = binding()
    const options = candidates()
    return {
      selected: selected?.modelName ?? null,
      available: Boolean(selected && find(selected, options)?.approved),
      candidates: options
    }
  }

  return { binding, settings, find }
}

function configureSearch(
  db: Database.Database,
  source: ToolSourceService,
  options: ReturnType<typeof catalog>
) {
  const { find, settings } = options
  async function configure(input: WebConfiguration): Promise<WebSettings> {
    if (input.action === 'unbind') {
      db.prepare('delete from agent_web_binding').run()
      return settings()
    }
    const candidate = find(input)
    if (!candidate || (input.action === 'bind' && !candidate.approved)) throw new AppError('TOOL_DISABLED')
    await verify(source, candidate)
    const current = find(input)
    if (!current || (input.action === 'bind' && !current.approved)) throw new AppError('TOOL_DISABLED')
    if (input.action === 'approve') source.approve(current.serverId, current.toolName, current.schemaHash)
    else
      db.prepare(
        `insert or replace into agent_web_binding(singleton,model_name,schema_hash,server_hash)
      values(1,?,?,?)`
      ).run(current.modelName, current.schemaHash, current.serverHash)
    return settings()
  }

  return configure
}

export function createSearchBinding(db: Database.Database, source: ToolSourceService) {
  const options = catalog(db, source)
  const { binding, settings, find } = options
  const configure = configureSearch(db, source, options)
  function check(expected?: Binding) {
    const active = binding()
    const current = active && find(active)
    if (!current?.approved || (expected && !find(expected, [current])))
      throw new AppError('TOOL_DISABLED', { detail: '请在工具设置中绑定已批准的搜索服务。' })
    return current
  }

  async function search(input: z.infer<typeof searchInput>, signal: AbortSignal) {
    const { query, limit = 3, locale } = searchInput.parse(input)
    const selected = check()
    if (signal.aborted) throw new AppError('AGENT_RUN_CANCELLED')
    const { schema, properties } = await verify(source, selected)
    const args = {
      query,
      ...(properties.limit ? { limit } : {}),
      ...(properties.locale && locale ? { locale } : {})
    }
    if (!schema.safeParse(args).success) throw new AppError('TOOL_INPUT_INVALID')
    check(selected)
    const result = await source.call(selected.serverId, selected.toolName, args, { signal, timeoutMs: 10000 })
    if (signal.aborted) throw new AppError('AGENT_RUN_CANCELLED')
    check(selected)
    if (result.isError) throw new AppError('TOOL_EXECUTION_BLOCKED', { detail: '搜索服务无法完成查询。' })
    return results(result.content, limit)
  }

  return { settings, configure, check, search, binding, boundModelName: () => binding()?.modelName ?? null }
}
