export interface McpServerBaseConfig {
  id: string
  timeoutMs?: number
}

export type McpTransport = 'stdio' | 'http' | 'sse'

export interface StdioMcpServerConfig extends McpServerBaseConfig {
  transport: 'stdio'
  command: string
  args: string[]
  env: Record<string, string>
}

export interface HttpMcpServerConfig extends McpServerBaseConfig {
  transport: 'http'
  url: string
  headers: Record<string, string>
}

export interface SseMcpServerConfig extends McpServerBaseConfig {
  transport: 'sse'
  url: string
  headers: Record<string, string>
}

export type McpServerConfig = StdioMcpServerConfig | HttpMcpServerConfig | SseMcpServerConfig

export function normalizeMcpServerId(value: string): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  const prefixed = normalized.length >= 2 ? normalized : `mcp-${normalized || 'server'}`
  return prefixed.slice(0, 32).replace(/-$/g, '')
}

export function cloneMcpServerConfig(config: McpServerConfig): McpServerConfig {
  if (config.transport === 'stdio') {
    return {
      ...config,
      args: [...config.args],
      env: { ...config.env }
    }
  }
  return {
    ...config,
    headers: { ...config.headers }
  }
}

export function mcpServerConfigKey(config: McpServerConfig): string {
  if (config.transport === 'stdio') {
    return JSON.stringify({
      id: config.id,
      transport: config.transport,
      command: config.command,
      args: config.args,
      env: config.env,
      timeoutMs: config.timeoutMs ?? null
    })
  }
  return JSON.stringify({
    id: config.id,
    transport: config.transport,
    url: config.url,
    headers: config.headers,
    timeoutMs: config.timeoutMs ?? null
  })
}
