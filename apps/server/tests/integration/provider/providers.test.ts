import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import { SEEDREAM_CAPABILITIES, type ProviderCapabilities } from '@agent2live/contracts'
import {
  ProviderConnectionService,
  ProviderRegistry,
  applyProviderConnectionConversion,
  normalizeProviderBaseUrl
} from '../../../src/domains/provider'
import { AuditService } from '../../../src/platform/services/audit'
import { StaticSecretResolver } from '../../../src/platform/services/secret-resolver'
import { createTestApp } from '../../helpers/app'
import { png } from '../../helpers/files'

const IMAGE_CAPABILITIES = {
  schemaVersion: 'provider-capabilities/1',
  image: {
    maxReferenceImages: 4,
    maxPromptChars: 20000,
    supportsNegativePrompt: true,
    supportsWeightSyntax: true,
    supportsSeed: true,
    maxCount: 4,
    sizes: ['512x896', '1024x1792']
  }
} satisfies ProviderCapabilities

const CHAT_CAPABILITIES = {
  schemaVersion: 'provider-capabilities/1',
  chat: { maxImages: 8, maxPromptChars: 20000, supportsVision: true }
} satisfies ProviderCapabilities

const ARK_CHAT_MODEL = {
  id: 'doubao-seed-2-1-pro-260915',
  name: 'doubao-seed-2-1-pro',
  kind: 'chat' as const,
  adapter: 'openai-compatible' as const,
  capabilities: {
    schemaVersion: 'provider-capabilities/1' as const,
    chat: { maxImages: 8, maxPromptChars: 20_000, supportsVision: true }
  }
}
const ARK_IMAGE_MODEL = {
  id: 'doubao-seedream-5-0-pro-260628',
  name: 'Seedream',
  kind: 'image' as const,
  adapter: 'seedream' as const,
  capabilities: {
    schemaVersion: 'provider-capabilities/1' as const,
    image: {
      maxReferenceImages: 4,
      maxPromptChars: 20_000,
      supportsNegativePrompt: false,
      supportsWeightSyntax: false,
      supportsSeed: true,
      maxCount: 4,
      sizes: ['1024x1024']
    }
  }
}

const TEST_SEEDREAM_CAPABILITIES = {
  schemaVersion: 'provider-capabilities/1' as const,
  image: {
    maxReferenceImages: 4,
    maxPromptChars: 20_000,
    supportsNegativePrompt: false,
    supportsWeightSyntax: false,
    supportsSeed: true,
    maxCount: 4,
    sizes: ['1024x1024']
  }
}

function chatProfile(id: string) {
  return {
    id,
    name: null,
    kind: 'chat' as const,
    adapter: 'openai-compatible' as const,
    capabilities: CHAT_CAPABILITIES
  }
}

function imageProfile(id: string) {
  return {
    id,
    name: null,
    kind: 'image' as const,
    adapter: 'seedream' as const,
    capabilities: TEST_SEEDREAM_CAPABILITIES
  }
}

interface CapturedProviderRequest {
  path: string
  authorization: string | null
  body: Record<string, unknown>
}

interface ProviderTestServer {
  baseUrl: string
  requests: CapturedProviderRequest[]
  close(): Promise<void>
}

async function startProviderTestServer(): Promise<ProviderTestServer> {
  const requests: CapturedProviderRequest[] = []
  const pngBytes = await png(64, 64)
  const discovered = { data: [{ id: 'chat-b' }, { id: 'chat-c' }] }
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw.length > 0 ? (JSON.parse(raw) as Record<string, unknown>) : {}
      requests.push({
        path: request.url ?? '',
        authorization:
          typeof request.headers.authorization === 'string' ? request.headers.authorization : null,
        body
      })
      response.writeHead(200, { 'content-type': 'application/json' })
      if (request.url === '/v1/models') {
        response.end(JSON.stringify(discovered))
        return
      }
      if (request.url === '/v1/chat/completions') {
        response.end(
          JSON.stringify({
            model: body['model'],
            choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }]
          })
        )
        return
      }
      response.end(
        JSON.stringify({ model: body['model'], data: [{ b64_json: pngBytes.toString('base64') }] })
      )
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

async function emitChatModel(
  service: ProviderConnectionService,
  registry: ProviderRegistry,
  connectionId: string
) {
  const selection = service.resolveModel(connectionId, 'chat')
  const provider = await registry.chat(connectionId, selection)
  await provider.generate({ messages: [{ role: 'user', content: 'hi' }] }, { requestId: 'req-outbound' })
  return selection
}

async function emitImageModel(
  service: ProviderConnectionService,
  registry: ProviderRegistry,
  connectionId: string
) {
  const selection = service.resolveModel(connectionId, 'image')
  const provider = await registry.image(connectionId, selection)
  await provider.generate(
    { prompt: 'a square', size: '1024x1024', count: 1 },
    { requestId: 'req-outbound-image' }
  )
  return selection
}

function patchProvider(
  ctx: Awaited<ReturnType<typeof createTestApp>>,
  connectionId: string,
  rowVersion: number,
  payload: Record<string, unknown>
) {
  return ctx.app.inject({
    method: 'PATCH',
    url: `/api/v1/providers/${connectionId}`,
    headers: { ...ctx.auth, 'if-match': `"${rowVersion}"` },
    payload
  })
}

describe('provider connections', () => {
  it('creates a mock connection idempotently, hides secret fields, and updates with CAS', async () => {
    const ctx = await createTestApp()
    try {
      const payload = {
        label: 'Mock Art',
        kind: 'image',
        adapter: 'mock',
        enabled: true,
        capabilities: IMAGE_CAPABILITIES
      }
      const headers = { ...ctx.auth, 'idempotency-key': 'provider-create-mock-0001' }
      const created = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/providers',
        headers,
        payload
      })
      expect(created.statusCode).toBe(201)
      const provider = created.json<{ id: string; rowVersion: number; hasSecret: boolean }>()
      expect(provider).toMatchObject({ hasSecret: false })
      expect(created.payload).not.toContain('secret_ref')
      expect(created.payload).not.toContain('secretRef')
      expect(
        ctx.db.prepare("select scope_kind, scope_id from event_log where type = 'provider.created'").get()
      ).toEqual({ scope_kind: 'system', scope_id: 'system' })

      const replay = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/providers',
        headers,
        payload
      })
      expect(replay.statusCode).toBe(201)
      expect(replay.json()).toEqual(provider)

      const list = await ctx.app.inject({
        method: 'GET',
        url: '/api/v1/providers',
        headers: ctx.auth
      })
      expect(list.json<{ items: unknown[] }>().items).toHaveLength(1)

      const updated = await ctx.app.inject({
        method: 'PATCH',
        url: `/api/v1/providers/${provider.id}`,
        headers: { ...ctx.auth, 'if-match': `"${provider.rowVersion}"` },
        payload: { label: 'Renamed' }
      })
      expect(updated.statusCode).toBe(200)
      expect(updated.json()).toMatchObject({
        label: 'Renamed',
        rowVersion: provider.rowVersion + 1
      })

      const stale = await ctx.app.inject({
        method: 'PATCH',
        url: `/api/v1/providers/${provider.id}`,
        headers: { ...ctx.auth, 'if-match': `"${provider.rowVersion}"` },
        payload: { label: 'Lost' }
      })
      expect(stale.statusCode).toBe(409)
      expect(stale.json()).toMatchObject({ error: { code: 'ROW_VERSION_CONFLICT' } })
    } finally {
      await ctx.close()
    }
  })

  it('enforces adapter profiles and only enables real providers with a resolvable secret', async () => {
    const ctx = await createTestApp({
      secrets: new StaticSecretResolver(new Map([['sec_01J00000000000000000000000', 'sk-test-value']]))
    })
    try {
      const seedreamAsChat = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/providers',
        headers: { ...ctx.auth, 'idempotency-key': 'provider-create-bad-seedream' },
        payload: {
          label: 'seedream',
          kind: 'chat',
          adapter: 'seedream',
          capabilities: CHAT_CAPABILITIES
        }
      })
      expect(seedreamAsChat.statusCode).toBe(400)
      expect(seedreamAsChat.json()).toMatchObject({ error: { code: 'REQUEST_INVALID' } })

      const enabledWithoutSecret = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/providers',
        headers: { ...ctx.auth, 'idempotency-key': 'provider-create-no-secret' },
        payload: {
          label: 'OpenAI',
          kind: 'chat',
          adapter: 'openai-compatible',
          baseUrl: 'https://api.example.com/v1',
          model: 'vision-model',
          enabled: true,
          capabilities: CHAT_CAPABILITIES
        }
      })
      expect(enabledWithoutSecret.statusCode).toBe(422)
      expect(enabledWithoutSecret.json()).toMatchObject({
        error: { code: 'PROVIDER_NOT_CONFIGURED' }
      })

      const disabled = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/providers',
        headers: { ...ctx.auth, 'idempotency-key': 'provider-create-disabled' },
        payload: {
          label: 'OpenAI',
          kind: 'chat',
          adapter: 'openai-compatible',
          baseUrl: 'https://api.example.com/v1',
          model: 'vision-model',
          enabled: false,
          capabilities: CHAT_CAPABILITIES
        }
      })
      expect(disabled.statusCode).toBe(201)
      const provider = disabled.json<{ id: string; rowVersion: number; hasSecret: boolean }>()
      expect(provider.hasSecret).toBe(false)

      const enabled = await ctx.app.inject({
        method: 'PATCH',
        url: `/api/v1/providers/${provider.id}`,
        headers: { ...ctx.auth, 'if-match': `"${provider.rowVersion}"` },
        payload: { secretRef: 'sec_01J00000000000000000000000', enabled: true }
      })
      expect(enabled.statusCode).toBe(200)
      expect(enabled.json()).toMatchObject({
        hasSecret: true,
        enabled: true,
        rowVersion: provider.rowVersion + 1
      })
      expect(enabled.payload).not.toContain('sec_01J00000000000000000000000')

      const badCapabilities = await ctx.app.inject({
        method: 'PATCH',
        url: `/api/v1/providers/${provider.id}`,
        headers: {
          ...ctx.auth,
          'if-match': `"${enabled.json<{ rowVersion: number }>().rowVersion}"`
        },
        payload: {
          capabilities: {
            schemaVersion: 'provider-capabilities/1',
            image: {
              maxReferenceImages: 1,
              maxPromptChars: 20000,
              supportsNegativePrompt: false,
              supportsWeightSyntax: false,
              supportsSeed: false,
              maxCount: 1,
              sizes: ['512x896']
            }
          }
        }
      })
      expect(badCapabilities.statusCode).toBe(400)
      expect(badCapabilities.json()).toMatchObject({ error: { code: 'REQUEST_INVALID' } })

      const unknownSecret = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/providers',
        headers: { ...ctx.auth, 'idempotency-key': 'provider-create-unknown-secret' },
        payload: {
          label: 'OpenAI',
          kind: 'chat',
          adapter: 'openai-compatible',
          baseUrl: 'https://api.example.com/v1',
          model: 'vision-model',
          enabled: true,
          secretRef: 'sec_01J00000000000000000000001',
          capabilities: CHAT_CAPABILITIES
        }
      })
      expect(unknownSecret.statusCode).toBe(422)
      expect(unknownSecret.json()).toMatchObject({ error: { code: 'PROVIDER_NOT_CONFIGURED' } })
    } finally {
      await ctx.close()
    }
  })

  it('resolves mock adapters and records invocation outcomes without payloads', async () => {
    const ctx = await createTestApp()
    try {
      const ids = { requestId: 'req_provider_registry', traceId: 'trc_provider_registry' }
      const imageConnection = ctx.services.providerConnections.create(
        {
          label: 'Mock Art',
          kind: 'image',
          adapter: 'mock',
          enabled: true,
          capabilities: IMAGE_CAPABILITIES
        },
        ids
      )
      const chatConnection = ctx.services.providerConnections.create(
        {
          label: 'Mock Chat',
          kind: 'chat',
          adapter: 'mock',
          enabled: true,
          capabilities: CHAT_CAPABILITIES
        },
        ids
      )
      const imageSelection = ctx.services.providerConnections.resolveModel(imageConnection.id, 'image')
      const image = await ctx.services.providerRegistry.image(imageConnection.id, imageSelection)
      const generated = await image.generate(
        { prompt: 'a prompt', size: '512x896', count: 1 },
        { requestId: 'req_image' }
      )
      expect(generated.images).toHaveLength(1)
      const chatSelection = ctx.services.providerConnections.resolveModel(chatConnection.id, 'chat')
      const chat = await ctx.services.providerRegistry.chat(chatConnection.id, chatSelection)
      const completion = await chat.generate(
        { messages: [{ role: 'user', content: 'hi' }] },
        { requestId: 'req_chat' }
      )
      expect(JSON.parse(completion.text)).toMatchObject({ operations: expect.any(Array) })

      const invocations = ctx.services.providerInvocations
      const hash = 'a'.repeat(64)
      const succeeded = invocations.start({
        connectionId: imageConnection.id,
        purpose: 'image.generate',
        requestHash: hash,
        model: 'mock-art'
      })
      invocations.succeed(succeeded, { latencyMs: 12, outputUnits: 1 })
      const failed = invocations.start({
        connectionId: chatConnection.id,
        purpose: 'prompt.reverse',
        requestHash: hash,
        model: 'mock-art'
      })
      invocations.fail(failed, 'PROVIDER_TIMEOUT', 30, {
        status: 504,
        providerCode: 'Timeout'
      })
      const cancelled = invocations.start({
        connectionId: chatConnection.id,
        purpose: 'prompt.suggestion',
        requestHash: hash,
        model: 'mock-art'
      })
      invocations.cancel(cancelled, 5)
      const rows = ctx.db
        .prepare(
          `select status, latency_ms, input_units, output_units, error_code, error_detail_json
           from provider_invocations order by id`
        )
        .all()
      expect(rows).toEqual(
        expect.arrayContaining([
          {
            status: 'succeeded',
            latency_ms: 12,
            input_units: null,
            output_units: 1,
            error_code: null,
            error_detail_json: null
          },
          {
            status: 'failed',
            latency_ms: 30,
            input_units: null,
            output_units: null,
            error_code: 'PROVIDER_TIMEOUT',
            error_detail_json: '{"status":504,"providerCode":"Timeout"}'
          },
          {
            status: 'cancelled',
            latency_ms: 5,
            input_units: null,
            output_units: null,
            error_code: null,
            error_detail_json: null
          }
        ])
      )
      expect(JSON.stringify(rows)).not.toContain('a prompt')
    } finally {
      await ctx.close()
    }
  })

  it('probes a provider without requiring an idempotency key and returns only safe metadata', async () => {
    const ctx = await createTestApp()
    try {
      const created = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/providers',
        headers: { ...ctx.auth, 'idempotency-key': 'provider-probe-chat' },
        payload: {
          label: 'Mock Chat',
          kind: 'chat',
          adapter: 'mock',
          enabled: true,
          capabilities: CHAT_CAPABILITIES
        }
      })
      expect(created.statusCode).toBe(201)
      const provider = created.json<{ id: string; rowVersion: number; enabled: boolean }>()

      const probe = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/providers/${provider.id}/test`,
        headers: ctx.auth,
        payload: {}
      })
      expect(probe.statusCode).toBe(200)
      expect(probe.json()).toMatchObject({
        ok: true,
        kind: 'chat',
        adapter: 'mock',
        model: 'mock-art',
        billable: false
      })
      expect(probe.payload).not.toMatch(/apiKey|secretRef|responseText/)

      const unknown = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/providers/conn_01J00000000000000000000000/test',
        headers: ctx.auth,
        payload: {}
      })
      expect(unknown.statusCode).toBe(404)
      expect(unknown.json()).toMatchObject({ error: { code: 'RESOURCE_NOT_FOUND' } })

      const extra = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/providers/${provider.id}/test`,
        headers: ctx.auth,
        payload: { apiKey: 'sk-should-not-be-accepted' }
      })
      expect(extra.statusCode).toBe(400)
      expect(extra.json()).toMatchObject({ error: { code: 'REQUEST_INVALID' } })

      const disabled = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/providers',
        headers: { ...ctx.auth, 'idempotency-key': 'provider-probe-disabled' },
        payload: {
          label: 'Disabled Chat',
          kind: 'chat',
          adapter: 'mock',
          enabled: false,
          capabilities: CHAT_CAPABILITIES
        }
      })
      expect(disabled.statusCode).toBe(201)
      const disabledProbe = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/providers/${disabled.json<{ id: string }>().id}/test`,
        headers: ctx.auth,
        payload: {}
      })
      expect(disabledProbe.statusCode).toBe(422)
      expect(disabledProbe.json()).toMatchObject({
        error: { code: 'PROVIDER_NOT_CONFIGURED' }
      })
    } finally {
      await ctx.close()
    }
  })

  it('stores a multi-model catalog on a fixed Ark connection and resolves selections', async () => {
    const ctx = await createTestApp({
      secrets: new StaticSecretResolver(new Map([['sec_01J00000000000000000000000', 'sk-test-value']]))
    })
    try {
      const created = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/providers',
        headers: { ...ctx.auth, 'idempotency-key': 'provider-ark-catalog-0001' },
        payload: {
          label: '火山方舟',
          kind: 'chat',
          adapter: 'openai-compatible',
          model: ARK_CHAT_MODEL.id,
          capabilities: ARK_CHAT_MODEL.capabilities,
          presetId: 'volcengine-ark',
          models: [ARK_CHAT_MODEL, ARK_IMAGE_MODEL],
          secretRef: 'sec_01J00000000000000000000000',
          enabled: true
        }
      })
      expect(created.statusCode).toBe(201)
      const provider = created.json<{
        id: string
        baseUrl: string
        models: Array<{ id: string; kind: string }>
        modelsRefreshedAt: string | null
        rowVersion: number
      }>()
      expect(provider.baseUrl).toBe('https://ark.cn-beijing.volces.com/api/v3')
      // 固定 Provider 的产品预设模型（Chat/视觉/生图）始终可用。
      expect(provider.models).toHaveLength(9)
      expect(provider.modelsRefreshedAt).toBe(new Date(ctx.clock.now()).toISOString())
      expect(ctx.services.providerConnections.get(provider.id).modelsRefreshedAt).toBe(ctx.clock.now())

      const chat = ctx.services.providerConnections.resolveModel(provider.id, 'chat')
      expect(chat).toMatchObject({
        modelId: 'doubao-seed-2-1-pro-260915',
        adapter: 'openai-compatible'
      })
      const image = ctx.services.providerConnections.resolveModel(
        provider.id,
        'image',
        'doubao-seedream-5-0-pro-260628'
      )
      expect(image).toMatchObject({ modelId: 'doubao-seedream-5-0-pro-260628', adapter: 'seedream' })
      expect(() =>
        ctx.services.providerConnections.resolveModel(provider.id, 'image', 'missing-model')
      ).toThrow(expect.objectContaining({ code: 'PROVIDER_MODEL_NOT_AVAILABLE' }))
    } finally {
      await ctx.close()
    }
  })

  it('rejects a base URL change on a fixed-preset connection', async () => {
    const ctx = await createTestApp({
      secrets: new StaticSecretResolver(new Map([['sec_01J00000000000000000000000', 'sk-test-value']]))
    })
    try {
      const created = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/providers',
        headers: { ...ctx.auth, 'idempotency-key': 'provider-fixed-url-lock-0001' },
        payload: {
          label: 'DeepSeek',
          kind: 'chat',
          adapter: 'openai-compatible',
          presetId: 'deepseek-chat',
          model: 'deepseek-flash',
          capabilities: CHAT_CAPABILITIES,
          secretRef: 'sec_01J00000000000000000000000',
          enabled: true
        }
      })
      expect(created.statusCode).toBe(201)
      const provider = created.json<{ id: string; baseUrl: string; rowVersion: number }>()
      expect(provider.baseUrl).toBe('https://api.deepseek.com/v1')

      const redirected = await ctx.app.inject({
        method: 'PATCH',
        url: `/api/v1/providers/${provider.id}`,
        headers: { ...ctx.auth, 'if-match': `"${provider.rowVersion}"` },
        payload: { baseUrl: 'https://attacker.example.com/v1' }
      })
      expect(redirected.statusCode).toBe(400)
      expect(redirected.json()).toMatchObject({ error: { code: 'REQUEST_INVALID' } })
      expect(
        ctx.db
          .prepare('select base_url, secret_ref, row_version from provider_connections where id = ?')
          .get(provider.id)
      ).toEqual({
        base_url: 'https://api.deepseek.com/v1',
        secret_ref: 'sec_01J00000000000000000000000',
        row_version: provider.rowVersion
      })
    } finally {
      await ctx.close()
    }
  })

  it('uses the selected model id and adapter instead of the legacy model field', async () => {
    const ctx = await createTestApp()
    try {
      const created = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/providers',
        headers: { ...ctx.auth, 'idempotency-key': 'provider-registry-selection-0001' },
        payload: {
          label: 'Mock Chat',
          kind: 'chat',
          adapter: 'mock',
          capabilities: CHAT_CAPABILITIES,
          models: [
            {
              id: 'mock-chat-a',
              name: null,
              kind: 'chat',
              adapter: 'mock',
              capabilities: CHAT_CAPABILITIES
            },
            {
              id: 'mock-chat-b',
              name: null,
              kind: 'chat',
              adapter: 'mock',
              capabilities: CHAT_CAPABILITIES
            }
          ]
        }
      })
      const provider = created.json<{ id: string }>()
      const selection = ctx.services.providerConnections.resolveModel(provider.id, 'chat', 'mock-chat-b')
      expect(selection.modelId).toBe('mock-chat-b')
      const chat = await ctx.services.providerRegistry.chat(provider.id, selection)
      const result = await chat.generate(
        { messages: [{ role: 'user', content: 'hi' }] },
        { requestId: 'req-selection' }
      )
      expect(result.model).toBe('mock-art')
    } finally {
      await ctx.close()
    }
  })

  it('normalizes seedream endpoint URLs to the API root they are built from', () => {
    expect(
      normalizeProviderBaseUrl('seedream', 'https://ark.cn-beijing.volces.com/api/v3/images/generations')
    ).toBe('https://ark.cn-beijing.volces.com/api/v3')
    expect(
      normalizeProviderBaseUrl('seedream', 'https://ark.cn-beijing.volces.com/api/v3/images/generations/')
    ).toBe('https://ark.cn-beijing.volces.com/api/v3')
    expect(
      normalizeProviderBaseUrl(
        'seedream',
        'https://ark.cn-beijing.volces.com/api/v3/images/generations/images/generations'
      )
    ).toBe('https://ark.cn-beijing.volces.com/api/v3')
    expect(normalizeProviderBaseUrl('seedream', 'https://ark.cn-beijing.volces.com/api/v3')).toBe(
      'https://ark.cn-beijing.volces.com/api/v3'
    )
    expect(
      normalizeProviderBaseUrl('openai-compatible', 'https://api.example.com/v1/images/generations')
    ).toBe('https://api.example.com/v1/images/generations')
    expect(normalizeProviderBaseUrl('seedream', null)).toBeNull()
    expect(normalizeProviderBaseUrl('seedream', undefined)).toBeUndefined()
  })

  it('rejects a seedream base URL that embeds the image endpoint mid-path', () => {
    expect(() =>
      normalizeProviderBaseUrl('seedream', 'https://proxy.example.com/api/v3/images/generations/extra')
    ).toThrow(expect.objectContaining({ code: 'REQUEST_INVALID' }))
  })

  it('stores a normalized seedream base URL on create and update', async () => {
    const ctx = await createTestApp({
      secrets: new StaticSecretResolver(new Map([['sec_01J00000000000000000000000', 'sk-test-value']]))
    })
    try {
      const created = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/providers',
        headers: { ...ctx.auth, 'idempotency-key': 'provider-create-seedream-endpoint' },
        payload: {
          label: 'Seedream',
          kind: 'image',
          adapter: 'seedream',
          baseUrl: 'https://ark.cn-beijing.volces.com/api/v3/images/generations',
          model: 'doubao-seedream-5-0-pro-260628',
          secretRef: 'sec_01J00000000000000000000000',
          capabilities: SEEDREAM_CAPABILITIES
        }
      })
      expect(created.statusCode).toBe(201)
      expect(created.json()).toMatchObject({
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3'
      })
      const provider = created.json<{ id: string; rowVersion: number }>()

      const rejected = await ctx.app.inject({
        method: 'PATCH',
        url: `/api/v1/providers/${provider.id}`,
        headers: { ...ctx.auth, 'if-match': `"${provider.rowVersion}"` },
        payload: { baseUrl: 'https://ark.cn-beijing.volces.com/api/v3/images/generations/extra' }
      })
      expect(rejected.statusCode).toBe(400)
      expect(rejected.json()).toMatchObject({ error: { code: 'REQUEST_INVALID' } })

      const updated = await ctx.app.inject({
        method: 'PATCH',
        url: `/api/v1/providers/${provider.id}`,
        headers: { ...ctx.auth, 'if-match': `"${provider.rowVersion}"` },
        payload: { baseUrl: 'https://ark.cn-beijing.volces.com/api/v3/images/generations/' }
      })
      expect(updated.statusCode).toBe(200)
      expect(updated.json()).toMatchObject({
        baseUrl: 'https://ark.cn-beijing.volces.com/api/v3'
      })
      expect(
        ctx.db.prepare('select base_url from provider_connections where id = ?').get(provider.id)
      ).toEqual({ base_url: 'https://ark.cn-beijing.volces.com/api/v3' })
    } finally {
      await ctx.close()
    }
  })
})

describe('provider legacy single-model create', () => {
  it('derives a single-model catalog and resolves its default', async () => {
    const ctx = await createTestApp({
      secrets: new StaticSecretResolver(new Map([['sec_01J00000000000000000000000', 'sk-test-value']]))
    })
    try {
      const created = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/providers',
        headers: { ...ctx.auth, 'idempotency-key': 'provider-legacy-model-0001' },
        payload: {
          label: 'Legacy',
          kind: 'chat',
          adapter: 'openai-compatible',
          baseUrl: 'https://api.example.com/v1',
          model: 'legacy-model',
          capabilities: CHAT_CAPABILITIES,
          secretRef: 'sec_01J00000000000000000000000',
          enabled: true
        }
      })
      expect(created.statusCode).toBe(201)
      const provider = created.json<{
        id: string
        presetId: string | null
        defaultModelId: string | null
        models: Array<{ id: string; kind: string }>
      }>()
      expect(provider).toMatchObject({ presetId: 'custom', defaultModelId: 'legacy-model' })
      expect(provider.models).toEqual([
        expect.objectContaining({ id: 'legacy-model', kind: 'chat', adapter: 'openai-compatible' })
      ])
      expect(provider).not.toHaveProperty('model')
      expect(provider).not.toHaveProperty('capabilities')
      const row = ctx.db
        .prepare(
          'select model, capabilities_json, config_json, preset_id from provider_connections where id = ?'
        )
        .get(provider.id) as {
        model: string | null
        capabilities_json: string
        config_json: string
        preset_id: string | null
      }
      expect(row).toMatchObject({ model: null, capabilities_json: '{}', preset_id: 'custom' })
      expect(JSON.parse(row.config_json)).toMatchObject({
        schemaVersion: 'provider-config/1',
        defaultModelId: 'legacy-model',
        models: [expect.objectContaining({ id: 'legacy-model', kind: 'chat' })]
      })
      expect(ctx.services.providerConnections.resolveModel(provider.id, 'chat').modelId).toBe('legacy-model')
    } finally {
      await ctx.close()
    }
  })
})

describe('provider strict catalog reads', () => {
  it('rejects legacy config and retired capability keys instead of rewriting them', async () => {
    const ctx = await createTestApp()
    try {
      const insert = ctx.db.prepare(
        `insert into provider_connections
         (id, label, kind, adapter, base_url, model, secret_ref, config_json, capabilities_json, enabled,
          created_at, updated_at, row_version)
         values (?, ?, 'chat', 'openai-compatible', 'https://api.example.com/v1', ?, null, ?, ?, 1, 1, 1, 1)`
      )
      insert.run('conn_legacy_raw', 'legacy', 'legacy-model', '{}', JSON.stringify(CHAT_CAPABILITIES))
      insert.run(
        'conn_retired_raw',
        'retired',
        'catalog-chat',
        JSON.stringify({
          schemaVersion: 'provider-config/1',
          models: [
            {
              id: 'catalog-chat',
              name: null,
              kind: 'chat',
              adapter: 'openai-compatible',
              capabilities: {
                schemaVersion: 'provider-capabilities/1',
                chat: {
                  maxImages: 8,
                  maxPromptChars: 20_000,
                  supportsVision: true,
                  supportsPromptCache: true
                }
              }
            }
          ],
          modelsRefreshedAt: 1
        }),
        JSON.stringify(CHAT_CAPABILITIES)
      )
      for (const id of ['conn_legacy_raw', 'conn_retired_raw']) {
        expect(() => ctx.services.providerConnections.get(id)).toThrow(
          expect.objectContaining({ code: 'SYS_INTERNAL' })
        )
        expect(() => ctx.services.providerConnections.resolveModel(id, 'chat')).toThrow(
          expect.objectContaining({ code: 'SYS_INTERNAL' })
        )
      }
    } finally {
      await ctx.close()
    }
  })
})

describe('provider catalog default model', () => {
  it('persists and resolves the catalog default model', async () => {
    const ctx = await createTestApp()
    try {
      const created = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/providers',
        headers: { ...ctx.auth, 'idempotency-key': 'provider-default-model-0001' },
        payload: {
          label: 'Mock Chat',
          kind: 'chat',
          adapter: 'mock',
          capabilities: CHAT_CAPABILITIES,
          models: [
            { id: 'mock-chat-a', name: null, kind: 'chat', adapter: 'mock', capabilities: CHAT_CAPABILITIES },
            { id: 'mock-chat-b', name: null, kind: 'chat', adapter: 'mock', capabilities: CHAT_CAPABILITIES }
          ]
        }
      })
      expect(created.statusCode).toBe(201)
      const provider = created.json<{ id: string; rowVersion: number; defaultModelId: string | null }>()
      expect(provider.defaultModelId).toBeNull()
      expect(ctx.services.providerConnections.resolveModel(provider.id, 'chat').modelId).toBe('mock-chat-a')
      const changed = await ctx.app.inject({
        method: 'PATCH',
        url: `/api/v1/providers/${provider.id}`,
        headers: { ...ctx.auth, 'if-match': `"${provider.rowVersion}"` },
        payload: { defaultModelId: 'mock-chat-b' }
      })
      expect(changed.statusCode).toBe(200)
      expect(changed.json<{ defaultModelId: string | null }>().defaultModelId).toBe('mock-chat-b')
      expect(ctx.services.providerConnections.resolveModel(provider.id, 'chat').modelId).toBe('mock-chat-b')
    } finally {
      await ctx.close()
    }
  })
})

describe('provider catalog default validation', () => {
  it('rejects unknown defaults and legacy update fields', async () => {
    const ctx = await createTestApp()
    try {
      const created = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/providers',
        headers: { ...ctx.auth, 'idempotency-key': 'provider-default-invalid-0001' },
        payload: {
          label: 'Mock Chat',
          kind: 'chat',
          adapter: 'mock',
          capabilities: CHAT_CAPABILITIES,
          models: [
            { id: 'mock-chat-a', name: null, kind: 'chat', adapter: 'mock', capabilities: CHAT_CAPABILITIES }
          ]
        }
      })
      const provider = created.json<{ id: string; rowVersion: number }>()
      const patch = (payload: Record<string, unknown>) =>
        ctx.app.inject({
          method: 'PATCH',
          url: `/api/v1/providers/${provider.id}`,
          headers: { ...ctx.auth, 'if-match': `"${provider.rowVersion}"` },
          payload
        })
      for (const payload of [
        { defaultModelId: 'missing-model' },
        { model: 'mock-chat-a' },
        { capabilities: CHAT_CAPABILITIES }
      ]) {
        const response = await patch(payload)
        expect(response.statusCode).toBe(400)
        expect(response.json()).toMatchObject({ error: { code: 'REQUEST_INVALID' } })
      }
      const unknownDefault = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/providers',
        headers: { ...ctx.auth, 'idempotency-key': 'provider-default-invalid-0002' },
        payload: {
          label: 'Mock Chat 2',
          kind: 'chat',
          adapter: 'mock',
          models: [
            { id: 'mock-chat-c', name: null, kind: 'chat', adapter: 'mock', capabilities: CHAT_CAPABILITIES }
          ],
          defaultModelId: 'not-in-catalog'
        }
      })
      expect(unknownDefault.statusCode).toBe(400)
      expect(unknownDefault.json()).toMatchObject({ error: { code: 'REQUEST_INVALID' } })
    } finally {
      await ctx.close()
    }
  })
})

describe('provider custom connection endpoint', () => {
  it('keeps a custom connection custom and allows moving its base URL', async () => {
    const ctx = await createTestApp({
      secrets: new StaticSecretResolver(new Map([['sec_01J00000000000000000000000', 'sk-test-value']]))
    })
    try {
      const created = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/providers',
        headers: { ...ctx.auth, 'idempotency-key': 'provider-custom-preset-url-0001' },
        payload: {
          label: '自定义 DeepSeek 代理',
          kind: 'chat',
          adapter: 'openai-compatible',
          baseUrl: 'https://api.deepseek.com/v1',
          presetId: 'custom',
          secretRef: 'sec_01J00000000000000000000000',
          enabled: true,
          models: [chatProfile('my-custom-model')],
          defaultModelId: 'my-custom-model'
        }
      })
      expect(created.statusCode).toBe(201)
      const custom = created.json<{
        id: string
        presetId: string | null
        rowVersion: number
        models: Array<{ id: string }>
      }>()
      expect(custom.presetId).toBe('custom')
      expect(custom.models.map((model) => model.id)).toEqual(['my-custom-model'])
      const moved = await ctx.app.inject({
        method: 'PATCH',
        url: `/api/v1/providers/${custom.id}`,
        headers: { ...ctx.auth, 'if-match': `"${custom.rowVersion}"` },
        payload: { baseUrl: 'https://proxy.example.com/v1' }
      })
      expect(moved.statusCode).toBe(200)
      expect(moved.json()).toMatchObject({
        presetId: 'custom',
        baseUrl: 'https://proxy.example.com/v1'
      })
    } finally {
      await ctx.close()
    }
  })
})

describe('provider legacy create classification', () => {
  it('classifies a legacy single-model create as custom', async () => {
    const ctx = await createTestApp({
      secrets: new StaticSecretResolver(new Map([['sec_01J00000000000000000000000', 'sk-test-value']]))
    })
    try {
      const legacy = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/providers',
        headers: { ...ctx.auth, 'idempotency-key': 'provider-legacy-preset-url-0001' },
        payload: {
          label: '旧 API 单模型',
          kind: 'chat',
          adapter: 'openai-compatible',
          baseUrl: 'https://api.deepseek.com/v1',
          model: 'legacy-ds',
          capabilities: CHAT_CAPABILITIES,
          secretRef: 'sec_01J00000000000000000000000',
          enabled: true
        }
      })
      expect(legacy.statusCode).toBe(201)
      const provider = legacy.json<{ presetId: string | null; models: Array<{ id: string }> }>()
      expect(provider.presetId).toBe('custom')
      expect(provider.models.map((model) => model.id)).toEqual(['legacy-ds'])
    } finally {
      await ctx.close()
    }
  })
})

describe('provider fixed preset extras', () => {
  it('merges fixed preset models with saved extras', async () => {
    const ctx = await createTestApp({
      secrets: new StaticSecretResolver(new Map([['sec_01J00000000000000000000000', 'sk-test-value']]))
    })
    try {
      const fixed = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/providers',
        headers: { ...ctx.auth, 'idempotency-key': 'provider-fixed-extra-0001' },
        payload: {
          label: 'DeepSeek',
          kind: 'chat',
          adapter: 'openai-compatible',
          presetId: 'deepseek-chat',
          secretRef: 'sec_01J00000000000000000000000',
          enabled: true,
          models: [chatProfile('deepseek-flash'), chatProfile('extra-model')],
          defaultModelId: 'extra-model'
        }
      })
      expect(fixed.statusCode).toBe(201)
      const provider = fixed.json<{
        id: string
        rowVersion: number
        presetId: string | null
        models: Array<{ id: string }>
      }>()
      expect(provider.presetId).toBe('deepseek-chat')
      expect(provider.models.map((model) => model.id)).toEqual(
        expect.arrayContaining(['deepseek-flash', 'deepseek-v4-pro', 'extra-model'])
      )
      expect(provider.models).toHaveLength(3)
      const redirected = await ctx.app.inject({
        method: 'PATCH',
        url: `/api/v1/providers/${provider.id}`,
        headers: { ...ctx.auth, 'if-match': `"${provider.rowVersion}"` },
        payload: { baseUrl: 'https://attacker.example.com/v1' }
      })
      expect(redirected.statusCode).toBe(400)
      const wrongKind = await ctx.app.inject({
        method: 'PATCH',
        url: `/api/v1/providers/${provider.id}`,
        headers: { ...ctx.auth, 'if-match': `"${provider.rowVersion}"` },
        payload: { models: [ARK_IMAGE_MODEL] }
      })
      expect(wrongKind.statusCode).toBe(400)
      expect(wrongKind.json()).toMatchObject({ error: { code: 'REQUEST_INVALID' } })
    } finally {
      await ctx.close()
    }
  })
})

describe('provider Ark mixed catalog routing', () => {
  it('resolves chat and image selections by target model capability', async () => {
    const ctx = await createTestApp({
      secrets: new StaticSecretResolver(new Map([['sec_01J00000000000000000000000', 'sk-test-value']]))
    })
    try {
      const mixed = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/providers',
        headers: { ...ctx.auth, 'idempotency-key': 'provider-ark-mixed-0001' },
        payload: {
          label: '方舟混合',
          kind: 'chat',
          adapter: 'openai-compatible',
          presetId: 'volcengine-ark',
          secretRef: 'sec_01J00000000000000000000000',
          enabled: true,
          models: [ARK_CHAT_MODEL, ARK_IMAGE_MODEL],
          defaultModelId: ARK_IMAGE_MODEL.id
        }
      })
      expect(mixed.statusCode).toBe(201)
      const provider = mixed.json<{
        id: string
        kind: string
        adapter: string
        presetId: string | null
        defaultModelId: string | null
        models: Array<{ id: string }>
      }>()
      expect(provider).toMatchObject({
        kind: 'chat',
        adapter: 'openai-compatible',
        presetId: 'volcengine-ark',
        defaultModelId: ARK_IMAGE_MODEL.id
      })
      expect(provider.models).toHaveLength(9)
      expect(ctx.services.providerConnections.resolveModel(provider.id, 'chat')).toMatchObject({
        modelId: ARK_CHAT_MODEL.id,
        adapter: 'openai-compatible'
      })
      expect(ctx.services.providerConnections.resolveModel(provider.id, 'image')).toMatchObject({
        modelId: ARK_IMAGE_MODEL.id,
        adapter: 'seedream'
      })
    } finally {
      await ctx.close()
    }
  })
})

describe('provider Ark image-only catalog', () => {
  it('allows seedream/image only for image-only catalogs', async () => {
    const ctx = await createTestApp({
      secrets: new StaticSecretResolver(new Map([['sec_01J00000000000000000000000', 'sk-test-value']]))
    })
    try {
      const pureImage = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/providers',
        headers: { ...ctx.auth, 'idempotency-key': 'provider-ark-image-only-0001' },
        payload: {
          label: '方舟纯生图',
          kind: 'image',
          adapter: 'seedream',
          presetId: 'volcengine-ark',
          secretRef: 'sec_01J00000000000000000000000',
          enabled: true,
          models: [ARK_IMAGE_MODEL],
          defaultModelId: ARK_IMAGE_MODEL.id
        }
      })
      expect(pureImage.statusCode).toBe(201)
      const pure = pureImage.json<{ id: string }>()
      expect(ctx.services.providerConnections.resolveModel(pure.id, 'image')).toMatchObject({
        modelId: ARK_IMAGE_MODEL.id,
        adapter: 'seedream'
      })
      const bad = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/providers',
        headers: { ...ctx.auth, 'idempotency-key': 'provider-ark-bad-seedream-0001' },
        payload: {
          label: '方舟错误适配器',
          kind: 'image',
          adapter: 'seedream',
          presetId: 'volcengine-ark',
          secretRef: 'sec_01J00000000000000000000000',
          enabled: true,
          models: [ARK_CHAT_MODEL, ARK_IMAGE_MODEL],
          defaultModelId: ARK_IMAGE_MODEL.id
        }
      })
      expect(bad.statusCode).toBe(400)
      expect(bad.json()).toMatchObject({ error: { code: 'REQUEST_INVALID' } })
    } finally {
      await ctx.close()
    }
  })
})

describe('provider outbound chat routing', () => {
  it('sends the catalog default model through create, default change, refresh and rotation', async () => {
    const server = await startProviderTestServer()
    const secrets = new StaticSecretResolver(
      new Map([
        ['sec_01J00000000000000000000000', 'sk-one'],
        ['sec_01J00000000000000000000001', 'sk-two']
      ])
    )
    const ctx = await createTestApp({ secrets })
    try {
      const created = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/providers',
        headers: { ...ctx.auth, 'idempotency-key': 'provider-outbound-create-0001' },
        payload: {
          label: '自定义对话',
          kind: 'chat',
          adapter: 'openai-compatible',
          baseUrl: server.baseUrl,
          presetId: 'custom',
          secretRef: 'sec_01J00000000000000000000000',
          enabled: true,
          models: [chatProfile('chat-a'), chatProfile('chat-b')],
          defaultModelId: 'chat-a'
        }
      })
      expect(created.statusCode).toBe(201)
      const connection = created.json<{ id: string; rowVersion: number; defaultModelId: string }>()
      expect(connection.defaultModelId).toBe('chat-a')
      const selection = await emitChatModel(
        ctx.services.providerConnections,
        ctx.services.providerRegistry,
        connection.id
      )
      expect(selection).toMatchObject({ modelId: 'chat-a', adapter: 'openai-compatible' })
      expect(server.requests.at(-1)).toMatchObject({
        path: '/v1/chat/completions',
        authorization: 'Bearer sk-one',
        body: { model: 'chat-a' }
      })
      const changed = await patchProvider(ctx, connection.id, connection.rowVersion, {
        defaultModelId: 'chat-b'
      })
      expect(changed.statusCode).toBe(200)
      const afterDefault = changed.json<{ rowVersion: number; defaultModelId: string }>()
      expect(afterDefault.defaultModelId).toBe('chat-b')
      await emitChatModel(ctx.services.providerConnections, ctx.services.providerRegistry, connection.id)
      expect(server.requests.at(-1)?.body['model']).toBe('chat-b')
      const refreshed = await ctx.app.inject({
        method: 'POST',
        url: `/api/v1/providers/${connection.id}/models/refresh`,
        headers: { ...ctx.auth, 'if-match': `"${afterDefault.rowVersion}"` }
      })
      expect(refreshed.statusCode).toBe(200)
      const afterRefresh = refreshed.json<{
        rowVersion: number
        defaultModelId: string | null
        models: Array<{ id: string }>
      }>()
      expect(afterRefresh.models.map((model) => model.id)).toEqual(['chat-b', 'chat-c'])
      expect(afterRefresh.defaultModelId).toBe('chat-b')
      const rotated = await patchProvider(ctx, connection.id, afterRefresh.rowVersion, {
        secretRef: 'sec_01J00000000000000000000001'
      })
      expect(rotated.statusCode).toBe(200)
      await emitChatModel(ctx.services.providerConnections, ctx.services.providerRegistry, connection.id)
      expect(server.requests.at(-1)).toMatchObject({
        authorization: 'Bearer sk-two',
        body: { model: 'chat-b' }
      })
    } finally {
      await ctx.close()
      await server.close()
    }
  })
})

describe('provider outbound restart routing', () => {
  it('keeps the resolved model and adapter after rebuilding services', async () => {
    const server = await startProviderTestServer()
    const secrets = new StaticSecretResolver(new Map([['sec_01J00000000000000000000000', 'sk-one']]))
    const ctx = await createTestApp({ secrets })
    try {
      const created = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/providers',
        headers: { ...ctx.auth, 'idempotency-key': 'provider-outbound-restart-0001' },
        payload: {
          label: '自定义对话',
          kind: 'chat',
          adapter: 'openai-compatible',
          baseUrl: server.baseUrl,
          presetId: 'custom',
          secretRef: 'sec_01J00000000000000000000000',
          enabled: true,
          models: [chatProfile('chat-a'), chatProfile('chat-b')],
          defaultModelId: 'chat-b'
        }
      })
      const connection = created.json<{ id: string }>()
      expect(applyProviderConnectionConversion(ctx.db)).toMatchObject({
        connections: 0,
        rebuiltCatalogs: 0,
        defaults: 0,
        capabilityCleanups: 0,
        presets: 0,
        skipped: []
      })
      const restarted = new ProviderConnectionService({
        db: ctx.db,
        events: ctx.eventStore,
        audit: new AuditService(ctx.db, ctx.clock),
        clock: ctx.clock
      })
      const registry = new ProviderRegistry(restarted, ctx.secrets)
      const selection = await emitChatModel(restarted, registry, connection.id)
      expect(selection).toMatchObject({ modelId: 'chat-b', adapter: 'openai-compatible' })
      expect(server.requests.at(-1)).toMatchObject({
        path: '/v1/chat/completions',
        authorization: 'Bearer sk-one',
        body: { model: 'chat-b' }
      })
    } finally {
      await ctx.close()
      await server.close()
    }
  })
})

describe('provider outbound image routing', () => {
  it('sends the default image model to the Seedream adapter', async () => {
    const server = await startProviderTestServer()
    const secrets = new StaticSecretResolver(new Map([['sec_01J00000000000000000000000', 'sk-one']]))
    const ctx = await createTestApp({ secrets })
    try {
      const created = await ctx.app.inject({
        method: 'POST',
        url: '/api/v1/providers',
        headers: { ...ctx.auth, 'idempotency-key': 'provider-outbound-image-0001' },
        payload: {
          label: '自定义生图',
          kind: 'image',
          adapter: 'seedream',
          baseUrl: server.baseUrl,
          presetId: 'custom',
          secretRef: 'sec_01J00000000000000000000000',
          enabled: true,
          models: [imageProfile('image-a'), imageProfile('image-b')],
          defaultModelId: 'image-b'
        }
      })
      const connection = created.json<{ id: string }>()
      const selection = await emitImageModel(
        ctx.services.providerConnections,
        ctx.services.providerRegistry,
        connection.id
      )
      expect(selection).toMatchObject({ modelId: 'image-b', adapter: 'seedream' })
      expect(server.requests.at(-1)).toMatchObject({
        path: '/v1/images/generations',
        authorization: 'Bearer sk-one',
        body: { model: 'image-b' }
      })
    } finally {
      await ctx.close()
      await server.close()
    }
  })
})

describe('provider corrupt catalog fail-closed', () => {
  it('never replaces a corrupt catalog with a billable default model', async () => {
    const ctx = await createTestApp({
      secrets: new StaticSecretResolver(new Map([['sec_01J00000000000000000000000', 'sk-test-value']]))
    })
    try {
      ctx.db
        .prepare(
          `insert into provider_connections
           (id, label, kind, adapter, base_url, model, secret_ref, config_json, capabilities_json, enabled,
            created_at, updated_at, row_version, preset_id)
           values ('conn_corrupt', 'Corrupt', 'chat', 'openai-compatible', 'https://api.deepseek.com/v1',
                   'poison-model', 'sec_01J00000000000000000000000',
                   '{"schemaVersion":"provider-config/1","models":"broken"}', '{}', 1, 1, 1, 1, 'deepseek-chat')`
        )
        .run()
      expect(() => ctx.services.providerConnections.resolveModel('conn_corrupt', 'chat')).toThrow(
        expect.objectContaining({ code: 'SYS_INTERNAL' })
      )
      await expect(
        ctx.services.providerProbes.probe('conn_corrupt', { allowBillableRequest: false }, 'req-corrupt')
      ).rejects.toMatchObject({ code: 'SYS_INTERNAL' })
      const list = await ctx.app.inject({ method: 'GET', url: '/api/v1/providers', headers: ctx.auth })
      expect(list.statusCode).toBe(500)
      expect(list.payload).not.toContain('deepseek-flash')
      expect(list.payload).not.toContain('poison-model')
    } finally {
      await ctx.close()
    }
  })
})

it('records cached input units for succeeded provider invocations', async () => {
  const ctx = await createTestApp()
  try {
    const connection = ctx.services.providerConnections.create(
      {
        label: 'Mock Chat',
        kind: 'chat',
        adapter: 'mock',
        enabled: true,
        capabilities: CHAT_CAPABILITIES
      },
      { requestId: 'req_provider_cache', traceId: 'trc_provider_cache' }
    )
    const invocations = ctx.services.providerInvocations
    const id = invocations.start({
      connectionId: connection.id,
      purpose: 'prompt.suggestion',
      requestHash: 'b'.repeat(64),
      model: 'mock-chat'
    })
    invocations.succeed(id, { latencyMs: 7, inputUnits: 9, cachedInputUnits: 6, outputUnits: 2 })
    const row = ctx.db
      .prepare('select input_units, output_units, cached_input_units from provider_invocations where id = ?')
      .get(id)
    expect(row).toEqual({ input_units: 9, output_units: 2, cached_input_units: 6 })
  } finally {
    await ctx.close()
  }
})
