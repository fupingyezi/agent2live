import { describe, expect, it } from 'vitest'
import { ProviderError } from '@agent2live/providers'
import { estimateTokens, type ProviderChatInput } from '@agent2live/agent-runtime'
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

it('counts the OpenAI wire schema selected for the model rather than the unnormalized tool', async () => {
  const gateway = createServerProviderGateway({
    registry: {} as never,
    connections: {
      resolveModel: () => ({
        adapter: 'openai-compatible',
        providerConnectionId: 'pconn_1',
        capabilities: {}
      })
    } as never,
    invocations: {} as never,
    clock: { now: () => 1000 }
  })
  const capabilities = await gateway.capabilities!({ connectionId: 'conn_1', modelId: 'model_1' })
  const tuple = {
    name: 'test.tuple',
    description: 'tuple',
    parametersJson: {
      type: 'array',
      items: [{ type: 'string' }, { type: 'number' }],
      additionalItems: false
    }
  }
  const expected = estimateTokens(
    JSON.stringify([
      {
        type: 'function',
        function: {
          name: 'test_tuple',
          description: 'tuple',
          parameters: {
            type: 'array',
            items: { anyOf: [{ type: 'string' }, { type: 'number' }] },
            minItems: 2,
            maxItems: 2
          }
        }
      }
    ])
  )
  expect(capabilities.estimateToolTokens?.([tuple])).toBe(expected)
  expect(capabilities.estimateToolTokens?.([])).toBe(0)
})

it('retains observed ratios per connection and model without mutating another run snapshot', async () => {
  const gateway = createServerProviderGateway({
    registry: {} as never,
    connections: {
      resolveModel: () => ({ adapter: 'openai-compatible', capabilities: {} })
    } as never,
    invocations: {} as never,
    clock: { now: () => 1000 }
  })
  const model = { connectionId: 'conn_1', modelId: 'model_1' }
  const initial = await gateway.capabilities!(model)
  expect(initial.inputTokenEstimateRatio).toBe(1)
  initial.recordInputTokenEstimateRatio?.(2)
  expect((await gateway.capabilities!(model)).inputTokenEstimateRatio).toBe(2)
  expect(initial.inputTokenEstimateRatio).toBe(1)
  expect((await gateway.capabilities!({ ...model, modelId: 'model_2' })).inputTokenEstimateRatio).toBe(1)
  expect((await gateway.capabilities!({ ...model, connectionId: 'conn_2' })).inputTokenEstimateRatio).toBe(1)
})
