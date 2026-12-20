import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import type {
  HttpMcpServerConfig,
  McpServerConfig,
  SseMcpServerConfig,
  StdioMcpServerConfig
} from './server-config'
import { createSafeMcpFetch, type McpFetch } from './safe-fetch'

/** MCP server 启动参数：stdio/http/sse 的 union 与细分类型均定义并导出自 server-config.ts。 */
export type {
  HttpMcpServerConfig,
  McpServerConfig,
  SseMcpServerConfig,
  StdioMcpServerConfig
} from './server-config'

/** 一次发现返回的工具形状；inputSchema 是 MCP 原样的 JSON Schema。 */
export interface McpToolDescriptor {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface McpToolCallResult {
  content: unknown
  images?: { assetId: string; mimeType: 'image/png' }[]
  isError: boolean
}

/** 调用方合并取消信号与超时后交给客户端；两者由客户端共同遵守。 */
export interface McpCallOptions {
  runId?: string
  snapshot?: unknown
  signal: AbortSignal
  timeoutMs: number
}

export interface McpClient {
  listTools(): Promise<McpToolDescriptor[]>
  callTool(name: string, args: Record<string, unknown>, input: McpCallOptions): Promise<McpToolCallResult>
  close(): Promise<void>
}

export interface McpClientFactory {
  connect(source: McpServerConfig): Promise<McpClient>
}

/** 单来源一次发现允许的工具数上限；超出说明对端没有遵守发现契约，整个来源不可信。 */
export const MAX_TOOLS_PER_SOURCE = 100

/** 单来源一次发现所有描述符序列化后的总字节上限，约束分页累积的内存与后续校验成本。 */
export const MAX_DISCOVERY_BYTES = 1_048_576

export type McpDiscoveryLimitCode = 'MCP_TOOL_COUNT_LIMIT' | 'MCP_DISCOVERY_BYTES_LIMIT'

/** 发现结果超过硬上限时抛出；来源层据此把整个来源标记为不可用并记录审计原因。 */
export class McpDiscoveryLimitError extends Error {
  constructor(readonly code: McpDiscoveryLimitCode) {
    super(code)
    this.name = 'McpDiscoveryLimitError'
  }
}

/**
 * 对完整发现结果复算来源级上限，供任意客户端实现复用。
 * 不可序列化的描述符按跳过计数：它们随后会因 hash 失败被单独拒绝，不参与字节配额。
 */
export function discoveryLimitOf(tools: readonly McpToolDescriptor[]): McpDiscoveryLimitCode | null {
  if (tools.length > MAX_TOOLS_PER_SOURCE) return 'MCP_TOOL_COUNT_LIMIT'
  let bytes = 0
  for (const tool of tools) {
    let serialized: string | undefined
    try {
      serialized = JSON.stringify(tool)
    } catch {
      continue
    }
    if (typeof serialized !== 'string') continue
    bytes += Buffer.byteLength(serialized, 'utf8')
    if (bytes > MAX_DISCOVERY_BYTES) return 'MCP_DISCOVERY_BYTES_LIMIT'
  }
  return null
}

export interface StdioTransportParams {
  command: string
  args: string[]
  env: Record<string, string>
}

export interface StdioMcpClientFactoryOptions {
  clientName?: string
  clientVersion?: string
  /** 单次请求的协议层超时，与调用方自己的超时相互独立。 */
  requestTimeoutMs?: number
  /** 工具列表分页上限，防止异常服务端无限翻页。 */
  maxToolPages?: number
  /** 测试或宿主自定义传输的注入点；默认拉起 stdio 子进程。 */
  transportFactory?: (params: StdioTransportParams) => Transport
}

export interface McpClientTransportFactories {
  stdio?: (source: StdioMcpServerConfig) => Transport
  http?: (source: HttpMcpServerConfig) => Transport
  sse?: (source: SseMcpServerConfig) => Transport
}

export interface McpClientFactoryOptions {
  clientName?: string
  clientVersion?: string
  requestTimeoutMs?: number
  maxToolPages?: number
  transportFactories?: McpClientTransportFactories
  fetch?: McpFetch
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
    let totalBytes = 0
    let cursor: string | undefined
    for (let page = 0; ; page += 1) {
      if (page >= this.maxToolPages) throw new Error('MCP_TOOL_PAGINATION_LIMIT')
      const result = await this.client.listTools(cursor === undefined ? undefined : { cursor }, {
        timeout: this.requestTimeoutMs
      })
      // 单页大小由远端决定：在累积过程中同时检查数量与字节，避免等全部页到齐才收口。
      if (tools.length + result.tools.length > MAX_TOOLS_PER_SOURCE) {
        throw new McpDiscoveryLimitError('MCP_TOOL_COUNT_LIMIT')
      }
      for (const tool of result.tools) {
        const descriptor: McpToolDescriptor = {
          name: tool.name,
          description: tool.description ?? '',
          inputSchema: tool.inputSchema as Record<string, unknown>
        }
        try {
          totalBytes += Buffer.byteLength(JSON.stringify(descriptor), 'utf8')
        } catch {
          // 无法序列化的帧随后按单工具无效拒绝，不计入字节配额。
        }
        if (totalBytes > MAX_DISCOVERY_BYTES) {
          throw new McpDiscoveryLimitError('MCP_DISCOVERY_BYTES_LIMIT')
        }
        tools.push(descriptor)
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
 * 传入 env 非空时子进程只拿到这些已解析的值；为空时退回 SDK 的安全默认集合
 * （PATH 等运行必需变量），不会把宿主进程的完整环境带进外部工具。
 */
export function createStdioMcpClientFactory(options: StdioMcpClientFactoryOptions = {}): McpClientFactory {
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const maxToolPages = options.maxToolPages ?? DEFAULT_MAX_TOOL_PAGES
  return {
    async connect(source) {
      if (source.transport !== 'stdio') {
        throw new Error('MCP_TRANSPORT_UNSUPPORTED')
      }
      const params: StdioTransportParams = {
        command: source.command,
        args: [...source.args],
        env: Object.keys(source.env).length === 0 ? getDefaultEnvironment() : { ...source.env }
      }
      const transport = options.transportFactory
        ? options.transportFactory(params)
        : new StdioClientTransport(params)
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

async function connectTransport(
  transport: Transport,
  options: Pick<McpClientFactoryOptions, 'clientName' | 'clientVersion' | 'requestTimeoutMs' | 'maxToolPages'>
): Promise<McpClient> {
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS
  const maxToolPages = options.maxToolPages ?? DEFAULT_MAX_TOOL_PAGES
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

export function createMcpClientFactory(options: McpClientFactoryOptions = {}): McpClientFactory {
  const factories = options.transportFactories ?? {}
  const safeFetch = options.fetch ?? createSafeMcpFetch()
  return {
    async connect(source) {
      if (source.transport === 'stdio') {
        const transport =
          factories.stdio?.(source) ??
          new StdioClientTransport({
            command: source.command,
            args: [...source.args],
            env: Object.keys(source.env).length === 0 ? getDefaultEnvironment() : { ...source.env }
          })
        return connectTransport(transport, options)
      }
      const url = new URL(source.url)
      if (source.transport === 'http') {
        const transport =
          factories.http?.(source) ??
          new StreamableHTTPClientTransport(url, {
            requestInit: { headers: { ...source.headers } },
            redirectPolicy: 'same-origin',
            fetch: safeFetch
          })
        return connectTransport(transport, options)
      }
      const transport =
        factories.sse?.(source) ??
        new SSEClientTransport(url, {
          requestInit: { headers: { ...source.headers } },
          redirectPolicy: 'same-origin',
          fetch: safeFetch
        })
      return connectTransport(transport, options)
    }
  }
}
