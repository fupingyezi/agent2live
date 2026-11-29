import { afterEach, describe, expect, it } from 'vitest'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError
} from '@modelcontextprotocol/sdk/types.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import {
  createStdioMcpClientFactory,
  type McpClient,
  type McpSourceConfig,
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

function sourceOf(): McpSourceConfig {
  return {
    id: 'figma',
    command: 'node',
    args: ['fake-server.js', '--stdio'],
    env: { API_TOKEN: 'resolved-secret' }
  }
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
})
