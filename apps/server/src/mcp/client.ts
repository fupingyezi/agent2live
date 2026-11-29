import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

/** 外部工具来源的启动参数；env 是完整的子进程环境，不由宿主隐式继承。 */
export interface McpSourceConfig {
  id: string
  command: string
  args: string[]
  env: Record<string, string>
}

/** 一次发现返回的工具形状；inputSchema 是 MCP 原样的 JSON Schema。 */
export interface McpToolDescriptor {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface McpToolCallResult {
  content: unknown
  isError: boolean
}

/** 调用方合并取消信号与超时后交给客户端；两者由客户端共同遵守。 */
export interface McpCallOptions {
  signal: AbortSignal
  timeoutMs: number
}

export interface McpClient {
  listTools(): Promise<McpToolDescriptor[]>
  callTool(name: string, args: Record<string, unknown>, input: McpCallOptions): Promise<McpToolCallResult>
  close(): Promise<void>
}

export interface McpClientFactory {
  connect(source: McpSourceConfig): Promise<McpClient>
}

export interface StdioMcpClientFactoryOptions {
  clientName?: string
  clientVersion?: string
  /** 单次请求的协议层超时，与调用方自己的超时相互独立。 */
  requestTimeoutMs?: number
  /** 工具列表分页上限，防止异常服务端无限翻页。 */
  maxToolPages?: number
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000

const DEFAULT_MAX_TOOL_PAGES = 50

class SdkMcpClient implements McpClient {
  constructor(
    private readonly client: Client,
    private readonly requestTimeoutMs: number,
    private readonly maxToolPages: number
  ) {}

  async listTools(): Promise<McpToolDescriptor[]> {
    const tools: McpToolDescriptor[] = []
    const seenCursors = new Set<string>()
    let cursor: string | undefined
    for (let page = 0; ; page += 1) {
      if (page >= this.maxToolPages) throw new Error('MCP_TOOL_PAGINATION_LIMIT')
      const result = await this.client.listTools(cursor === undefined ? undefined : { cursor }, {
        timeout: this.requestTimeoutMs
      })
      for (const tool of result.tools) {
        tools.push({
          name: tool.name,
          description: tool.description ?? '',
          inputSchema: tool.inputSchema as Record<string, unknown>
        })
      }
      if (result.nextCursor === undefined) return tools
      if (seenCursors.has(result.nextCursor)) throw new Error('MCP_TOOL_PAGINATION_LOOP')
      seenCursors.add(result.nextCursor)
      cursor = result.nextCursor
    }
  }

  async callTool(
    name: string,
    args: Record<string, unknown>,
    input: McpCallOptions
  ): Promise<McpToolCallResult> {
    const result = await this.client.callTool({ name, arguments: args }, undefined, {
      signal: input.signal,
      timeout: input.timeoutMs
    })
    return { content: result.content, isError: result.isError === true }
  }

  async close(): Promise<void> {
    await this.client.close()
  }
}

/**
 * stdio 传输的生产实现：每次 connect 拉起一个独立子进程。
 * 来源未显式给出环境变量时退回 SDK 的安全默认集合，否则只使用配置声明的变量，
 * 避免宿主进程的密钥被无意带进外部工具。
 */
export function createStdioMcpClientFactory(options: StdioMcpClientFactoryOptions = {}): McpClientFactory {
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const maxToolPages = options.maxToolPages ?? DEFAULT_MAX_TOOL_PAGES
  return {
    async connect(source) {
      const transport = new StdioClientTransport({
        command: source.command,
        args: [...source.args],
        env: Object.keys(source.env).length === 0 ? getDefaultEnvironment() : { ...source.env }
      })
      const client = new Client(
        {
          name: options.clientName ?? 'agent2live',
          version: options.clientVersion ?? '0.1.0'
        },
        { capabilities: {} }
      )
      try {
        await client.connect(transport, { timeout: requestTimeoutMs })
      } catch (error) {
        await client.close().catch(() => undefined)
        throw error
      }
      return new SdkMcpClient(client, requestTimeoutMs, maxToolPages)
    }
  }
}
