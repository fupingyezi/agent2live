import { describe, expect, it } from 'vitest'
import { ProviderError } from '@agent2live/providers'
import type { ProviderChatInput } from '@agent2live/agent-runtime'
import { AppError } from '../../../platform/errors'
import { createServerProviderGateway } from '../gateway-provider'

const chatInput: ProviderChatInput = {
  runId: 'arun_1',
  stepIndex: 1,
  definitionId: 'test.agent',
  connectionId: 'conn_1',
  modelId: 'model_1',
  messages: [{ role: 'user', text: 'hi' }],
  tools: [],
  maxTokens: 128,
  responseFormat: 'json',
  signal: new AbortController().signal
}

function gatewayThrowing(error: unknown) {
  return createServerProviderGateway({
    registry: {
      async chat() {
        throw error
      }
    } as never,
    connections: {
      resolveModel: () => ({ providerConnectionId: 'pconn_1', capabilities: {} })
    } as never,
    invocations: {
      start: () => 'pinv_1',
      fail: () => undefined
    } as never,
    clock: { now: () => 1000 }
  })
}

describe('createServerProviderGateway', () => {
  it('forwards provider retry metadata through AgentRuntimeError details', async () => {
    const gateway = gatewayThrowing(
      new ProviderError('PROVIDER_RATE_LIMITED', 'rate limited', { retryAfterMs: 1200 })
    )

    await expect(gateway.chat(chatInput)).rejects.toMatchObject({
      code: 'PROVIDER_RATE_LIMITED',
      details: { runId: 'arun_1', retryable: true, retryAfterMs: 1200 }
    })
  })

  it('does not mark business AppError failures as retryable', async () => {
    const gateway = gatewayThrowing(new AppError('PROVIDER_NOT_CONFIGURED'))

    await expect(gateway.chat(chatInput)).rejects.toMatchObject({
      code: 'PROVIDER_NOT_CONFIGURED',
      details: { runId: 'arun_1' }
    })
  })
})
