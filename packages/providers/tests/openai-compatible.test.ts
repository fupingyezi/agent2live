import { afterEach, describe, expect, it } from 'vitest'
import { ProviderError } from '../src/errors'
import { OpenAIChatProvider } from '../src/openai-compatible'
import { sendJson, startTestServer, type TestServer } from './helpers'

let server: TestServer | null = null

afterEach(async () => {
  await server?.close()
  server = null
})

function provider(baseUrl: string): OpenAIChatProvider {
  return new OpenAIChatProvider({
    baseUrl,
    apiKey: 'test-secret-key',
    model: 'test-chat-model'
  })
}

describe('OpenAIChatProvider', () => {
  it('sends auth, model, and text messages; returns usage and request id', async () => {
    server = await startTestServer((request, response) => {
      response.setHeader('x-request-id', 'provider-req-1')
      sendJson(response, 200, {
        model: 'test-chat-model',
        choices: [{ message: { role: 'assistant', content: 'pong' } }],
        usage: { prompt_tokens: 7, completion_tokens: 2 }
      })
    })
    const result = await provider(`${server.url}/v1`).generate(
      {
        messages: [{ role: 'user', content: 'ping' }],
        temperature: 0.2,
        maxTokens: 32
      },
      { requestId: 'req-1' }
    )

    expect(result.text).toBe('pong')
    expect(result.providerRequestId).toBe('provider-req-1')
    expect(result.usage).toEqual({ inputTokens: 7, outputTokens: 2 })
    expect(server.requests[0]!.headers.authorization).toBe('Bearer test-secret-key')
    const body = JSON.parse(server.requests[0]!.body.toString('utf8'))
    expect(body).toMatchObject({ model: 'test-chat-model', temperature: 0.2, max_tokens: 32 })
    expect(body.messages).toEqual([{ role: 'user', content: 'ping' }])
  })

  it('converts image parts to OpenAI image_url data URLs', async () => {
    server = await startTestServer((_request, response) => {
      sendJson(response, 200, { choices: [{ message: { content: 'ok' } }] })
    })
    const image = Buffer.from([1, 2, 3])
    await provider(`${server.url}/v1`).generate(
      {
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'describe' },
              { type: 'image', mimeType: 'image/png', data: image }
            ]
          }
        ]
      },
      { requestId: 'req-2' }
    )

    const body = JSON.parse(server.requests[0]!.body.toString('utf8'))
    expect(body.messages[0].content[1]).toEqual({
      type: 'image_url',
      image_url: { url: `data:image/png;base64,${image.toString('base64')}` }
    })
  })

  it('requests JSON object mode when the caller requires structured output', async () => {
    server = await startTestServer((_request, response) => {
      sendJson(response, 200, { choices: [{ message: { content: '{}' } }] })
    })
    await provider(`${server.url}/v1`).generate(
      {
        messages: [{ role: 'user', content: 'return json' }],
        responseFormat: 'json'
      },
      { requestId: 'req-json' }
    )

    const body = JSON.parse(server.requests[0]!.body.toString('utf8'))
    expect(body.response_format).toEqual({ type: 'json_object' })
  })

  it('sends json_object format, omits cache keys and preserves finish reason', async () => {
    server = await startTestServer((_request, response) => {
      sendJson(response, 200, {
        choices: [{ message: { content: '{"answer":1}' }, finish_reason: 'length' }]
      })
    })
    const result = await provider(`${server.url}/v1`).generate(
      {
        messages: [{ role: 'user', content: 'return answer' }],
        responseFormat: 'json'
      },
      { requestId: 'req-structured' }
    )

    const body = JSON.parse(server.requests[0]!.body.toString('utf8'))
    expect(body.prompt_cache_key).toBeUndefined()
    expect(body.response_format).toEqual({ type: 'json_object' })
    expect(result.finishReason).toBe('length')
  })

  it('sends provider-safe tool names and restores runtime ids in tool calls', async () => {
    server = await startTestServer((_request, response) => {
      sendJson(response, 200, {
        choices: [
          {
            message: {
              content: '',
              tool_calls: [
                { id: 'call_1', type: 'function', function: { name: 'document_read', arguments: '{}' } }
              ]
            }
          }
        ]
      })
    })
    const result = await provider(`${server.url}/v1`).generate(
      {
        messages: [
          { role: 'user', content: 'read' },
          {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'call_0', name: 'document.read', argumentsJson: '{}' }]
          },
          { role: 'tool', content: '{}', toolCallId: 'call_0' }
        ],
        tools: [
          {
            type: 'function',
            function: { name: 'document.read', description: 'read', parameters: { type: 'object' } }
          }
        ]
      },
      { requestId: 'req-tool-names' }
    )

    const body = JSON.parse(server.requests[0]!.body.toString('utf8'))
    expect(body.tools[0].function.name).toBe('document_read')
    expect(body.messages[1].tool_calls[0].function.name).toBe('document_read')
    expect(result.toolCalls).toEqual([{ id: 'call_1', name: 'document.read', argumentsJson: '{}' }])
  })

  it('keeps colliding tool names distinct on the wire', async () => {
    server = await startTestServer((_request, response) => {
      sendJson(response, 200, { choices: [{ message: { content: 'ok' } }] })
    })
    await provider(`${server.url}/v1`).generate(
      {
        messages: [{ role: 'user', content: 'go' }],
        tools: [
          {
            type: 'function',
            function: { name: 'a.b', description: 'dotted', parameters: { type: 'object' } }
          },
          {
            type: 'function',
            function: { name: 'a_b', description: 'plain', parameters: { type: 'object' } }
          }
        ]
      },
      { requestId: 'req-tool-collision' }
    )

    const body = JSON.parse(server.requests[0]!.body.toString('utf8'))
    const names = body.tools.map((tool: { function: { name: string } }) => tool.function.name)
    expect(names).toEqual(['a_b', 'a_b_2'])
  })

  it('flattens tuple tool parameters that strict endpoints reject', async () => {
    server = await startTestServer((_request, response) => {
      sendJson(response, 200, { choices: [{ message: { content: 'ok' } }] })
    })
    await provider(`${server.url}/v1`).generate(
      {
        messages: [{ role: 'user', content: 'go' }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'layer.preview',
              description: 'preview',
              parameters: {
                type: 'object',
                properties: {
                  bbox: {
                    type: 'array',
                    items: [
                      { type: 'integer' },
                      { type: 'integer' },
                      { type: 'integer' },
                      { type: 'integer' }
                    ]
                  },
                  mixed: { type: 'array', items: [{ type: 'string' }, { type: 'number' }] }
                }
              }
            }
          }
        ]
      },
      { requestId: 'req-tuple' }
    )

    const body = JSON.parse(server.requests[0]!.body.toString('utf8'))
    expect(body.tools[0].function.name).toBe('layer_preview')
    expect(body.tools[0].function.parameters.properties.bbox).toEqual({
      type: 'array',
      items: { type: 'integer' },
      minItems: 4,
      maxItems: 4
    })
    expect(body.tools[0].function.parameters.properties.mixed).toEqual({
      type: 'array',
      items: { anyOf: [{ type: 'string' }, { type: 'number' }] },
      minItems: 2,
      maxItems: 2
    })
  })

  it('keeps the upstream message on provider errors', async () => {
    server = await startTestServer((_request, response) => {
      sendJson(response, 400, {
        error: {
          message: 'Invalid schema for function \'layer_preview\': items is not of types "boolean", "object"',
          type: 'invalid_request_error'
        }
      })
    })
    let error: unknown
    try {
      await provider(`${server.url}/v1`).generate(
        { messages: [{ role: 'user', content: 'go' }] },
        { requestId: 'req-message' }
      )
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(ProviderError)
    expect((error as ProviderError).providerMessage).toBe(
      'Invalid schema for function \'layer_preview\': items is not of types "boolean", "object"'
    )
  })

  it('maps 429 with retry-after without leaking key or prompt', async () => {
    server = await startTestServer((_request, response) => {
      response.setHeader('retry-after', '2')
      sendJson(response, 429, { error: { message: 'slow down' } })
    })
    let error: unknown
    try {
      await provider(`${server.url}/v1`).generate(
        {
          messages: [{ role: 'user', content: 'secret prompt' }]
        },
        { requestId: 'req-3' }
      )
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(ProviderError)
    expect(error).toMatchObject({ code: 'PROVIDER_RATE_LIMITED', retryable: true, retryAfterMs: 2000 })
    expect(JSON.stringify(error)).not.toContain('test-secret-key')
    expect(String(error)).not.toContain('secret prompt')
  })

  it('maps timeout and cancellation', async () => {
    server = await startTestServer(async (_request, response) => {
      await new Promise((resolve) => setTimeout(resolve, 200))
      sendJson(response, 200, { choices: [{ message: { content: 'late' } }] })
    })
    await expect(
      provider(`${server.url}/v1`).generate(
        {
          messages: [{ role: 'user', content: 'x' }]
        },
        { requestId: 'req-4', timeoutMs: 20 }
      )
    ).rejects.toMatchObject({
      code: 'PROVIDER_TIMEOUT'
    })

    const controller = new AbortController()
    controller.abort()
    await expect(
      provider(`${server.url}/v1`).generate(
        {
          messages: [{ role: 'user', content: 'x' }]
        },
        { requestId: 'req-5', signal: controller.signal }
      )
    ).rejects.toMatchObject({
      code: 'PROVIDER_CANCELLED'
    })
  })

  it('rejects malformed success bodies', async () => {
    server = await startTestServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{"choices":[]}')
    })
    await expect(
      provider(`${server.url}/v1`).generate(
        {
          messages: [{ role: 'user', content: 'x' }]
        },
        { requestId: 'req-6' }
      )
    ).rejects.toMatchObject({
      code: 'PROVIDER_INVALID_RESPONSE'
    })
  })
})

describe('OpenAIChatProvider content filter', () => {
  function serverWithFinish(reason: string, content: string) {
    return startTestServer((_request, response) => {
      sendJson(response, 200, {
        model: 'test-chat-model',
        choices: [{ message: { role: 'assistant', content }, finish_reason: reason }]
      })
    })
  }

  it('fails a content-filtered response even when partial text is present', async () => {
    server = await serverWithFinish('content_filter', 'partial')

    await expect(
      provider(`${server.url}/v1`).generate(
        { messages: [{ role: 'user', content: 'go' }] },
        { requestId: 'req-filter' }
      )
    ).rejects.toMatchObject({ code: 'PROVIDER_CONTENT_FILTERED', retryable: false })
  })

  it('normalizes the content_filtered alias', async () => {
    server = await serverWithFinish('content_filtered', '')

    await expect(
      provider(`${server.url}/v1`).generate(
        { messages: [{ role: 'user', content: 'go' }] },
        { requestId: 'req-filter-alias' }
      )
    ).rejects.toMatchObject({ code: 'PROVIDER_CONTENT_FILTERED' })
  })
})

describe('OpenAIChatProvider cached usage parsing', () => {
  it('reads cached input tokens from DeepSeek and OpenAI compatible usage shapes', async () => {
    const responses = [
      { prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 80 },
      { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 60 } },
      { input_tokens_details: { cached_tokens: 40 }, prompt_tokens: 100, completion_tokens: 20 },
      { prompt_tokens: 100, completion_tokens: 20, cached_tokens: 20 },
      { prompt_tokens: 100, completion_tokens: 20, prompt_cache_hit_tokens: 120 },
      { prompt_tokens: 100, completion_tokens: 20 }
    ]
    let index = 0
    server = await startTestServer((_request, response) => {
      sendJson(response, 200, {
        choices: [{ message: { content: 'ok' } }],
        usage: responses[index]!
      })
    })
    const results = []
    for (let run = 0; run < responses.length; run += 1) {
      index = run
      results.push(
        await provider(`${server.url}/v1`).generate(
          { messages: [{ role: 'user', content: 'hi' }] },
          { requestId: `req-usage-${run}` }
        )
      )
    }
    expect(results[0]!.usage).toEqual({ inputTokens: 100, outputTokens: 20, cachedInputTokens: 80 })
    expect(results[1]!.usage).toEqual({ inputTokens: 100, outputTokens: 20, cachedInputTokens: 60 })
    expect(results[2]!.usage).toEqual({ inputTokens: 100, outputTokens: 20, cachedInputTokens: 40 })
    expect(results[3]!.usage).toEqual({ inputTokens: 100, outputTokens: 20, cachedInputTokens: 20 })
    expect(results[4]!.usage).toEqual({ inputTokens: 100, outputTokens: 20 })
    expect(results[4]!.usage?.cachedInputTokens).toBeUndefined()
    expect(results[5]!.usage).toEqual({ inputTokens: 100, outputTokens: 20 })
  })
})
