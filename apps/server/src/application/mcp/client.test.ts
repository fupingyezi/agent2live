import { afterEach, describe, expect, it } from 'vitest'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type ListToolsResult
} from '@modelcontextprotocol/sdk/types.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import {
  createMcpClientFactory,
  createStdioMcpClientFactory,
  MAX_TOOLS_PER_SOURCE,
  type McpClient,
  type McpServerConfig,
  type StdioTransportParams
} from './client'

const cleanups: Array<() => void | Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

interface ServerHarness {
  server: Server
  clientTransport: InMemoryTransport
  slowStarted: Promise<void>
}

async function startServer(): Promise<ServerHarness> {
  let slowStartedResolve!: () => void
  const slowStarted = new Promise<void>((resolve) => {
    slowStartedResolve = resolve
  })
  const server = new Server({ name: 'fake-mcp', version: '1.0.0' }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [
      {
        name: 'echo',
        description: 'echo tool',
        inputSchema: {
          type: 'object' as const,
          properties: { text: { type: 'string' } }
        }
      }
    ]
  }))
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    if (request.params.name === 'slow') {
      slowStartedResolve()
      await new Promise<never>(() => undefined)
    }
    const args = request.params.arguments as { text?: string } | undefined
    return {
      content: [{ type: 'text' as const, text: args?.text ?? request.params.name }],
      ...(request.params.name === 'fail' ? { isError: true } : {})
    }
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  return { server, clientTransport, slowStarted }
}

function sourceOf(): Extract<McpServerConfig, { transport: 'stdio' }> {
  return {
    id: 'figma',
    transport: 'stdio',
    command: 'node',
    args: ['fake-server.js', '--stdio'],
    env: { API_TOKEN: 'resolved-secret' }
  }
}

describe('MCP client transport selection', () => {
  it('selects stdio, streamable HTTP, and SSE transports from the discriminated config', async () => {
    const selected: string[] = []
    let currentTransport: Transport | undefined
    const factory = createMcpClientFactory({
      transportFactories: {
        stdio: (source) => {
          selected.push(`stdio:${source.command}`)
          return currentTransport!
        },
        http: (source) => {
          selected.push(`http:${source.url}`)
          return currentTransport!
        },
        sse: (source) => {
          selected.push(`sse:${source.url}`)
          return currentTransport!
        }
      }
    })

    for (const source of [
      sourceOf(),
      {
        id: 'remote-http',
        transport: 'http',
        url: 'https://example.com/mcp',
        headers: { Authorization: 'Bearer secret' }
      },
      {
        id: 'remote-sse',
        transport: 'sse',
        url: 'https://example.com/sse',
        headers: {}
      }
    ] satisfies McpServerConfig[]) {
      const harness = await startServer()
      currentTransport = harness.clientTransport
      const client = await factory.connect(source)
      await client.close()
      await harness.server.close()
    }

    expect(selected).toEqual([
      'stdio:node',
      'http:https://example.com/mcp',
      'sse:https://example.com/sse'
    ])
  })
})

/** 按游标返回下一页；记录每次请求携带的游标，用于断言分页行为。 */
async function startPagedServer(nextPage: (cursor: string | undefined) => ListToolsResult): Promise<{
  server: Server
  clientTransport: InMemoryTransport
  cursors: Array<string | undefined>
}> {
  const cursors: Array<string | undefined> = []
  const server = new Server({ name: 'fake-mcp', version: '1.0.0' }, { capabilities: { tools: {} } })
  server.setRequestHandler(ListToolsRequestSchema, async (request) => {
    const cursor = request.params?.cursor
    cursors.push(cursor)
    return nextPage(cursor)
  })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  return { server, clientTransport, cursors }
}

class FailingTransport implements Transport {
  closeCalls = 0

  async start(): Promise<void> {
    throw new Error('spawn failed')
  }

  async send(): Promise<void> {}

  async close(): Promise<void> {
    this.closeCalls += 1
  }
}

describe('stdio mcp client factory', () => {
  it('passes command/args/env to the transport and speaks MCP through it', async () => {
    const { server, clientTransport } = await startServer()
    let captured: StdioTransportParams | undefined
    const factory = createStdioMcpClientFactory({
      transportFactory: (params) => {
        captured = params
        return clientTransport
      }
    })
    const client: McpClient = await factory.connect(sourceOf())
    cleanups.push(async () => {
      await client.close()
      await server.close()
    })

    expect(captured).toEqual({
      command: 'node',
      args: ['fake-server.js', '--stdio'],
      env: { API_TOKEN: 'resolved-secret' }
    })
    expect(await client.listTools()).toEqual([
      {
        name: 'echo',
        description: 'echo tool',
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string' } }
        }
      }
    ])
    expect(
      await client.callTool('echo', { text: 'hi' }, { signal: new AbortController().signal, timeoutMs: 1000 })
    ).toEqual({ content: [{ type: 'text', text: 'hi' }], isError: false })
    expect(
      await client.callTool('fail', {}, { signal: new AbortController().signal, timeoutMs: 1000 })
    ).toMatchObject({ isError: true })
  })

  it('closes the transport when the handshake fails', async () => {
    const transport = new FailingTransport()
    const factory = createStdioMcpClientFactory({ transportFactory: () => transport })

    await expect(factory.connect(sourceOf())).rejects.toThrow('spawn failed')
    expect(transport.closeCalls).toBe(1)
  })

  it('surfaces the SDK request-timeout code when a call exceeds its deadline', async () => {
    const { server, clientTransport } = await startServer()
    const factory = createStdioMcpClientFactory({
      transportFactory: () => clientTransport
    })
    const client = await factory.connect(sourceOf())
    cleanups.push(async () => {
      await client.close()
      await server.close()
    })

    const error = await client
      .callTool('slow', {}, { signal: new AbortController().signal, timeoutMs: 20 })
      .catch((failure: unknown) => failure)

    expect(error).toBeInstanceOf(McpError)
    expect((error as McpError).code).toBe(ErrorCode.RequestTimeout)
  })

  it('wraps a mid-call caller abort as the same RequestTimeout code', async () => {
    const harness = await startServer()
    const factory = createStdioMcpClientFactory({
      transportFactory: () => harness.clientTransport
    })
    const client = await factory.connect(sourceOf())
    cleanups.push(async () => {
      await client.close()
      await harness.server.close()
    })
    const controller = new AbortController()

    const pending = client
      .callTool('slow', {}, { signal: controller.signal, timeoutMs: 5000 })
      .catch((failure: unknown) => failure)
    await harness.slowStarted
    controller.abort()

    const error = await pending
    expect(error).toBeInstanceOf(McpError)
    expect((error as McpError).code).toBe(ErrorCode.RequestTimeout)
  })

  it('accumulates tools across every page until the server stops returning a cursor', async () => {
    const harness = await startPagedServer((cursor) =>
      cursor === undefined
        ? {
            tools: [
              {
                name: 'first',
                description: '',
                inputSchema: { type: 'object' as const, properties: {} }
              }
            ],
            nextCursor: 'page-2'
          }
        : {
            tools: [
              {
                name: 'second',
                description: '',
                inputSchema: { type: 'object' as const, properties: {} }
              }
            ]
          }
    )
    const factory = createStdioMcpClientFactory({
      transportFactory: () => harness.clientTransport
    })
    const client = await factory.connect(sourceOf())
    cleanups.push(async () => {
      await client.close().catch(() => undefined)
      await harness.server.close()
    })

    expect((await client.listTools()).map((tool) => tool.name)).toEqual(['first', 'second'])
    expect(harness.cursors).toEqual([undefined, 'page-2'])
  })

  it('stops at maxToolPages when the server keeps returning cursors', async () => {
    const harness = await startPagedServer((cursor) => ({
      tools: [
        {
          name: 'echo',
          description: '',
          inputSchema: { type: 'object' as const, properties: {} }
        }
      ],
      nextCursor: `${cursor ?? 'root'}-next`
    }))
    const factory = createStdioMcpClientFactory({
      transportFactory: () => harness.clientTransport,
      maxToolPages: 2
    })
    const client = await factory.connect(sourceOf())
    cleanups.push(async () => {
      await client.close().catch(() => undefined)
      await harness.server.close()
    })

    await expect(client.listTools()).rejects.toThrow('MCP_TOOL_PAGINATION_LIMIT')
    expect(harness.cursors).toHaveLength(2)
  })

  it('rejects a repeated cursor instead of paging forever', async () => {
    const harness = await startPagedServer(() => ({
      tools: [
        {
          name: 'echo',
          description: '',
          inputSchema: { type: 'object' as const, properties: {} }
        }
      ],
      nextCursor: 'same-cursor'
    }))
    const factory = createStdioMcpClientFactory({
      transportFactory: () => harness.clientTransport
    })
    const client = await factory.connect(sourceOf())
    cleanups.push(async () => {
      await client.close().catch(() => undefined)
      await harness.server.close()
    })

    await expect(client.listTools()).rejects.toThrow('MCP_TOOL_PAGINATION_LOOP')
    expect(harness.cursors).toEqual([undefined, 'same-cursor'])
  })

  it('rejects a discovery that exceeds the per-source tool count', async () => {
    const perPage = Math.ceil(MAX_TOOLS_PER_SOURCE / 2) + 1
    const harness = await startPagedServer(() => ({
      tools: Array.from({ length: perPage }, (_, index) => ({
        name: `tool_${index}`,
        description: '',
        inputSchema: { type: 'object' as const, properties: {} }
      })),
      nextCursor: 'more'
    }))
    const factory = createStdioMcpClientFactory({
      transportFactory: () => harness.clientTransport,
      maxToolPages: 5
    })
    const client = await factory.connect(sourceOf())
    cleanups.push(async () => {
      await client.close().catch(() => undefined)
      await harness.server.close()
    })

    await expect(client.listTools()).rejects.toMatchObject({ code: 'MCP_TOOL_COUNT_LIMIT' })
  })
})
