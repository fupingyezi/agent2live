import { afterEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createMockChatProvider } from '../mock'
import { OpenAIChatProvider } from '../openai-compatible'
import type { ChatProvider, ChatResult, ChatStreamEvent } from '../types'

const servers: Server[] = []

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.close(() => resolve())
        })
    )
  )
})

function sseFrame(payload: unknown): string {
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload)
  return `data: ${body}\n\n`
}

interface SseServerOptions {
  status?: number
  frames: string[]
  splitAt?: number
  /** 提供时按普通 JSON 响应返回，用于验证非流式路径仍然可用。 */
  json?: unknown
  /** 首个请求返回 400：模拟不支持 stream_options 的兼容实现。 */
  rejectFirst?: boolean
}

interface SseServer {
  baseUrl: string
  requests: Array<Record<string, unknown>>
}

/** 局部 SSE 服务：帧按固定窗口跨边界写出，解析器必须自己按行缓冲。 */
async function startSseServer(options: SseServerOptions): Promise<SseServer> {
  const requests: Array<Record<string, unknown>> = []
  let attempts = 0
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', (chunk: Buffer) => {
      raw += chunk.toString('utf8')
    })
    request.on('end', () => {
      requests.push(JSON.parse(raw) as Record<string, unknown>)
      attempts += 1
      if (options.rejectFirst === true && attempts === 1) {
        response.writeHead(400, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { code: 'unknown_parameter', message: 'stream_options' } }))
        return
      }
      if (options.json !== undefined) {
        response.writeHead(options.status ?? 200, {
          'content-type': 'application/json',
          'x-request-id': 'req_plain'
        })
        response.end(JSON.stringify(options.json))
        return
      }
      response.writeHead(options.status ?? 200, {
        'content-type': 'text/event-stream',
        'x-request-id': 'req_sse'
      })
      const payload = options.frames.join('')
      const size = options.splitAt ?? 9
      let offset = 0
      const write = (): void => {
        if (offset >= payload.length) {
          response.end()
          return
        }
        response.write(payload.slice(offset, offset + size))
        offset += size
        setTimeout(write, 1)
      }
      write()
    })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return { baseUrl: `http://127.0.0.1:${address.port}`, requests }
}

async function collect(
  stream: AsyncIterable<ChatStreamEvent>
): Promise<{ deltas: string[]; result: ChatResult }> {
  const deltas: string[] = []
  let result: ChatResult | null = null
  for await (const event of stream) {
    if (event.type === 'text_delta') deltas.push(event.text)
    else if (event.type === 'completed') result = event.result
  }
  if (result === null) throw new Error('stream ended without a completed event')
  return { deltas, result }
}

function providerAt(baseUrl: string): OpenAIChatProvider {
  return new OpenAIChatProvider({ baseUrl, apiKey: 'test-key', model: 'configured-model' })
}

function streamOf(provider: ChatProvider) {
  if (!provider.generateStream) throw new Error('provider does not support streaming')
  return provider.generateStream.bind(provider)
}

describe('mock chat streaming', () => {
  it('streams multiple deltas and completes with the full text', async () => {
    const provider = createMockChatProvider()
    const { deltas, result } = await collect(
      streamOf(provider)({ messages: [{ role: 'user', content: 'hello world' }] }, { requestId: 's1' })
    )
    expect(deltas.length).toBeGreaterThan(1)
    expect(deltas.join('')).toBe(result.text)
  })

  it('keeps usage and request id conventions from generate', async () => {
    const provider = createMockChatProvider()
    const request = { messages: [{ role: 'user' as const, content: 'same prompt' }] }
    const direct = await provider.generate(request, { requestId: 's2' })
    const { deltas, result } = await collect(streamOf(provider)(request, { requestId: 's2' }))
    expect(result.text).toBe(direct.text)
    expect(result.model).toBe(direct.model)
    expect(result.providerRequestId).toBe('mock-s2')
    expect(result.usage).toEqual(direct.usage)
    expect(deltas.join('')).toBe(direct.text)
  })

  it('only exposes tool calls in the completed result', async () => {
    const provider = createMockChatProvider()
    const envelope = {
      steps: [{ name: 'calc.eval', arguments: { expr: '1+1' } }],
      finalOutput: { answer: 2 }
    }
    const { deltas, result } = await collect(
      streamOf(provider)(
        {
          messages: [
            {
              role: 'user',
              content: `AGENT2LIVE_MOCK_TOOL=${Buffer.from(JSON.stringify(envelope)).toString('base64url')}`
            }
          ],
          tools: [
            {
              type: 'function',
              function: { name: 'calc.eval', description: '计算', parameters: { type: 'object' } }
            }
          ]
        },
        { requestId: 's3' }
      )
    )
    expect(deltas).toEqual([])
    expect(result.toolCalls).toEqual([
      { id: 'call_mock_1', name: 'calc.eval', argumentsJson: '{"expr":"1+1"}' }
    ])
  })
})

describe('openai-compatible chat streaming', () => {
  it('parses split SSE text, tool-call fragments and usage', async () => {
    const { baseUrl, requests } = await startSseServer({
      frames: [
        sseFrame({ model: 'stream-model', choices: [{ index: 0, delta: { content: '你' } }] }),
        sseFrame({ choices: [{ index: 0, delta: { content: '好' } }] }),
        sseFrame({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 1,
                    id: 'call_b',
                    type: 'function',
                    function: { name: 'test.', arguments: '{"b":' }
                  }
                ]
              }
            }
          ]
        }),
        sseFrame({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_a',
                    type: 'function',
                    function: { name: 'test.echo', arguments: '{"a":1}' }
                  }
                ]
              }
            }
          ]
        }),
        sseFrame({
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 1, function: { name: 'beta', arguments: '2}' } }] }
            }
          ]
        }),
        sseFrame({ choices: [], usage: { prompt_tokens: 11, completion_tokens: 7 } }),
        sseFrame('[DONE]')
      ]
    })
    const provider = providerAt(baseUrl)

    const { deltas, result } = await collect(
      streamOf(provider)({ messages: [{ role: 'user', content: 'hi' }] }, { requestId: 'r1' })
    )

    expect(requests[0]?.stream).toBe(true)
    expect(requests[0]?.stream_options).toEqual({ include_usage: true })
    expect(requests[0]?.model).toBe('configured-model')
    expect(deltas).toEqual(['你', '好'])
    expect(result).toMatchObject({
      text: '你好',
      model: 'stream-model',
      providerRequestId: 'req_sse',
      usage: { inputTokens: 11, outputTokens: 7 },
      toolCalls: [
        { id: 'call_a', name: 'test.echo', argumentsJson: '{"a":1}' },
        { id: 'call_b', name: 'test.beta', argumentsJson: '{"b":2}' }
      ]
    })
  })

  it('restores runtime tool ids from provider-safe streamed names', async () => {
    const { baseUrl, requests } = await startSseServer({
      frames: [
        sseFrame({
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_1',
                    type: 'function',
                    function: { name: 'layer_preview', arguments: '{}' }
                  }
                ]
              }
            }
          ]
        }),
        sseFrame({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 1 } }),
        sseFrame('[DONE]')
      ]
    })
    const provider = providerAt(baseUrl)

    const { result } = await collect(
      streamOf(provider)(
        {
          messages: [{ role: 'user', content: 'preview' }],
          tools: [
            {
              type: 'function',
              function: { name: 'layer.preview', description: 'preview', parameters: { type: 'object' } }
            }
          ]
        },
        { requestId: 'r-tool-names' }
      )
    )

    const sent = requests[0] as {
      tools?: Array<{ function: { name: string } }>
    }
    expect(sent.tools?.[0]?.function.name).toBe('layer_preview')
    expect(result.toolCalls).toEqual([{ id: 'call_1', name: 'layer.preview', argumentsJson: '{}' }])
  })

  it('retries once without stream_options when the provider rejects the field', async () => {
    const { baseUrl, requests } = await startSseServer({
      rejectFirst: true,
      frames: [
        sseFrame({ model: 'fallback-model', choices: [{ index: 0, delta: { content: 'ok' } }] }),
        sseFrame({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 3 } }),
        sseFrame('[DONE]')
      ]
    })
    const provider = providerAt(baseUrl)

    const { deltas, result } = await collect(
      streamOf(provider)({ messages: [{ role: 'user', content: 'hi' }] }, { requestId: 'r-fallback' })
    )

    expect(requests).toHaveLength(2)
    expect(requests[0]?.stream_options).toEqual({ include_usage: true })
    expect(requests[1]?.stream_options).toBeUndefined()
    expect(deltas).toEqual(['ok'])
    expect(result).toMatchObject({
      text: 'ok',
      model: 'fallback-model',
      usage: { inputTokens: 5, outputTokens: 3 }
    })
  })

  it('ignores non-data SSE fields and ends without a [DONE] sentinel', async () => {
    const { baseUrl } = await startSseServer({
      frames: [': keep-alive\n\n', 'event: message\n', sseFrame({ choices: [{ delta: { content: 'ok' } }] })]
    })
    const { deltas, result } = await collect(
      streamOf(providerAt(baseUrl))({ messages: [{ role: 'user', content: 'hi' }] }, { requestId: 'r2' })
    )
    expect(deltas).toEqual(['ok'])
    expect(result.text).toBe('ok')
    expect(result.usage).toBeNull()
    expect(result.toolCalls).toBeUndefined()
  })

  it('rejects malformed frames with the invalid-response code', async () => {
    const { baseUrl } = await startSseServer({
      frames: [sseFrame({ choices: [{ delta: { content: 'x' } }] }), sseFrame('{"choices":[}')]
    })
    await expect(
      collect(
        streamOf(providerAt(baseUrl))({ messages: [{ role: 'user', content: 'hi' }] }, { requestId: 'r3' })
      )
    ).rejects.toMatchObject({ name: 'ProviderError', code: 'PROVIDER_INVALID_RESPONSE' })
  })

  it('maps in-stream error frames and non-2xx responses to provider codes', async () => {
    const errorFrame = await startSseServer({
      frames: [sseFrame({ error: { code: 'rate_limit_exceeded', message: 'slow down' } })]
    })
    await expect(
      collect(
        streamOf(providerAt(errorFrame.baseUrl))(
          { messages: [{ role: 'user', content: 'hi' }] },
          { requestId: 'r4' }
        )
      )
    ).rejects.toMatchObject({ name: 'ProviderError', code: 'PROVIDER_RATE_LIMITED' })

    const rejected = await startSseServer({ status: 401, frames: ['{"error":{"code":"bad key"}}'] })
    await expect(
      collect(
        streamOf(providerAt(rejected.baseUrl))(
          { messages: [{ role: 'user', content: 'hi' }] },
          { requestId: 'r5' }
        )
      )
    ).rejects.toMatchObject({ name: 'ProviderError', code: 'PROVIDER_AUTH_FAILED' })
  })

  it('rejects a stream that completes without any content and names the finish reason', async () => {
    const { baseUrl } = await startSseServer({ frames: [sseFrame('[DONE]')] })
    await expect(
      collect(
        streamOf(providerAt(baseUrl))({ messages: [{ role: 'user', content: 'hi' }] }, { requestId: 'r6' })
      )
    ).rejects.toMatchObject({
      name: 'ProviderError',
      code: 'PROVIDER_INVALID_RESPONSE',
      message: expect.stringContaining('finish_reason=other'),
      providerMessage: expect.stringContaining('finish_reason=other')
    })
  })

  it('completes with the length finish reason when the output limit is hit before content', async () => {
    // 推理模型可能把输出预算全部用于 reasoning_content，正文为空但 finish_reason=length；
    // 这属于截断而不是坏响应，调用方需要拿到 finishReason 才能映射成截断错误。
    const { baseUrl } = await startSseServer({
      frames: [
        sseFrame({ choices: [{ index: 0, delta: { reasoning_content: '想一想' } }] }),
        sseFrame({ choices: [{ index: 0, delta: {}, finish_reason: 'length' }] }),
        sseFrame('[DONE]')
      ]
    })
    const { deltas, result } = await collect(
      streamOf(providerAt(baseUrl))(
        { messages: [{ role: 'user', content: 'hi' }] },
        { requestId: 'r-length' }
      )
    )
    expect(deltas).toEqual([])
    expect(result.text).toBe('')
    expect(result.finishReason).toBe('length')
  })

  it('names the finish reason when a stream ends with reasoning only', async () => {
    const { baseUrl } = await startSseServer({
      frames: [
        sseFrame({ choices: [{ index: 0, delta: { reasoning_content: '想一想' } }] }),
        sseFrame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
        sseFrame('[DONE]')
      ]
    })
    await expect(
      collect(
        streamOf(providerAt(baseUrl))({ messages: [{ role: 'user', content: 'hi' }] }, { requestId: 'r7' })
      )
    ).rejects.toMatchObject({
      name: 'ProviderError',
      code: 'PROVIDER_INVALID_RESPONSE',
      message: expect.stringContaining('finish_reason=stop'),
      providerMessage: expect.stringContaining('reasoning-only')
    })
  })

  it('streams reasoning separately from visible text', async () => {
    const { baseUrl } = await startSseServer({
      frames: [
        sseFrame({ choices: [{ index: 0, delta: { reasoning_content: '先检查输入' } }] }),
        sseFrame({ choices: [{ index: 0, delta: { content: '完成' } }] }),
        sseFrame({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
        sseFrame('[DONE]')
      ]
    })
    const events: ChatStreamEvent[] = []
    for await (const event of streamOf(providerAt(baseUrl))(
      { messages: [{ role: 'user', content: 'hi' }] },
      { requestId: 'r-reasoning' }
    )) {
      events.push(event)
    }

    expect(events.slice(0, 2)).toEqual([
      { type: 'reasoning_delta', text: '先检查输入' },
      { type: 'text_delta', text: '完成' }
    ])
  })

  it('keeps the length finish reason on an empty non-streaming reply', async () => {
    const { baseUrl } = await startSseServer({
      frames: [],
      json: {
        model: 'plain-model',
        choices: [{ message: { content: null }, finish_reason: 'length' }]
      }
    })
    const result = await providerAt(baseUrl).generate(
      { messages: [{ role: 'user', content: 'hi' }] },
      { requestId: 'r9' }
    )
    expect(result.text).toBe('')
    expect(result.finishReason).toBe('length')
  })

  it('rejects an empty non-streaming reply and names the finish reason', async () => {
    const { baseUrl } = await startSseServer({
      frames: [],
      json: { choices: [{ message: { content: null }, finish_reason: 'stop' }] }
    })
    await expect(
      providerAt(baseUrl).generate({ messages: [{ role: 'user', content: 'hi' }] }, { requestId: 'r10' })
    ).rejects.toMatchObject({
      name: 'ProviderError',
      code: 'PROVIDER_INVALID_RESPONSE',
      message: expect.stringContaining('finish_reason=stop'),
      providerMessage: expect.stringContaining('finish_reason=stop')
    })
  })

  it('keeps the non-streaming generate path intact', async () => {
    const { baseUrl, requests } = await startSseServer({
      frames: [],
      json: {
        model: 'plain-model',
        choices: [{ message: { content: 'plain reply' } }],
        usage: { prompt_tokens: 3, completion_tokens: 2 }
      }
    })
    const result = await providerAt(baseUrl).generate(
      { messages: [{ role: 'user', content: 'hi' }] },
      { requestId: 'r7' }
    )
    expect(requests[0]?.stream).toBeUndefined()
    expect(result).toMatchObject({
      text: 'plain reply',
      model: 'plain-model',
      providerRequestId: 'req_plain',
      usage: { inputTokens: 3, outputTokens: 2 }
    })
  })
})

describe('OpenAIChatProvider content filter streaming', () => {
  it('fails the stream when the final frame reports content_filter', async () => {
    const { baseUrl } = await startSseServer({
      frames: [
        sseFrame({ choices: [{ index: 0, delta: { content: 'partial' } }] }),
        sseFrame({ choices: [{ index: 0, delta: {}, finish_reason: 'content_filter' }] }),
        sseFrame('[DONE]')
      ]
    })

    await expect(
      collect(
        streamOf(providerAt(baseUrl))(
          { messages: [{ role: 'user', content: 'hi' }] },
          { requestId: 'r-filter' }
        )
      )
    ).rejects.toMatchObject({ code: 'PROVIDER_CONTENT_FILTERED', retryable: false })
  })
})

describe('openai-compatible cached usage streaming', () => {
  it('parses cached input tokens from the final streaming usage frame', async () => {
    const { baseUrl } = await startSseServer({
      frames: [
        sseFrame({ choices: [{ index: 0, delta: { content: 'ok' } }] }),
        sseFrame({
          choices: [],
          usage: { prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 80 }
        }),
        sseFrame('[DONE]')
      ]
    })
    const provider = providerAt(baseUrl)
    const { result } = await collect(
      streamOf(provider)({ messages: [{ role: 'user', content: 'hi' }] }, { requestId: 'r-cache' })
    )
    expect(result.usage).toEqual({ inputTokens: 100, outputTokens: 20, cachedInputTokens: 80 })
  })
})
