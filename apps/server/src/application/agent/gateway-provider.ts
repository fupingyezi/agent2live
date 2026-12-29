import { hashCanonical } from '@agent2live/contracts'
import {
  AgentRuntimeError,
  estimateTokens,
  serializableMessages,
  type AgentProviderCapabilities,
  type AgentProviderGateway,
  type Clock,
  type ProviderChatInput,
  type ProviderChatResult
} from '@agent2live/agent-runtime'
import {
  ProviderError,
  openAIWireTools,
  type ChatMessage,
  type ChatResult,
  type ChatToolSpec,
  type ChatUsage
} from '@agent2live/providers'
import { AppError } from '../../platform/errors'
import type { AssetService } from '../../platform/services/assets'
import type { ProviderConnectionService } from '../../domains/provider'
import type { ProviderInvocationService } from '../../domains/provider'
import { providerFailureDetail } from '../../domains/provider'
import type { ProviderRegistry } from '../../domains/provider'
import { ARTWORK_PROMPT_REVERSE_ID, ARTWORK_PROMPT_SYNC_ID } from '../../domains/artwork'

/** Agent 运行时消费的宿主服务面：Provider 网关注入与资产读取。 */
export interface AgentRuntimeServices {
  providerRegistry: ProviderRegistry
  providerConnections: ProviderConnectionService
  providerInvocations: ProviderInvocationService
  assets: AssetService
}

/** 只有 ProviderError 携带重试元数据；业务 AppError 不能因此被误判为可重试。 */
function providerErrorDetails(error: ProviderError | AppError, runId: string): Record<string, unknown> {
  if (!(error instanceof ProviderError)) return { runId }
  return {
    runId,
    retryable: error.retryable,
    retryAfterMs: error.retryAfterMs,
    ...(error.providerStatus === null ? {} : { providerStatus: error.providerStatus }),
    ...(error.providerCode === null ? {} : { providerCode: error.providerCode }),
    ...(error.providerMessage === null ? {} : { providerMessage: error.providerMessage })
  }
}

function invocationPurpose(definitionId: string): 'prompt.reverse' | 'prompt.sync' | 'prompt.suggestion' {
  if (definitionId === ARTWORK_PROMPT_REVERSE_ID) {
    return 'prompt.reverse'
  }
  if (definitionId === ARTWORK_PROMPT_SYNC_ID) {
    return 'prompt.sync'
  }
  return 'prompt.suggestion'
}

function toChatMessage(message: ProviderChatInput['messages'][number]): ChatMessage {
  if (message.role === 'tool') {
    return { role: 'tool', content: message.text, toolCallId: message.toolCallId ?? '' }
  }
  if (message.images && message.images.length > 0) {
    return {
      role: message.role,
      content: [
        { type: 'text' as const, text: message.text },
        ...message.images.map((image) => ({
          type: 'image' as const,
          mimeType: image.mimeType,
          data: image.data
        }))
      ],
      ...(message.toolCalls ? { toolCalls: message.toolCalls } : {})
    }
  }
  return {
    role: message.role,
    content: message.text,
    ...(message.toolCalls ? { toolCalls: message.toolCalls } : {})
  }
}

function toChatTools(tools: readonly ProviderChatInput['tools'][number][]): ChatToolSpec[] {
  return tools.map((tool) => ({
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parametersJson }
  }))
}

function estimateOpenAITools(tools: readonly ProviderChatInput['tools'][number][]): number {
  return tools.length === 0 ? 0 : estimateTokens(JSON.stringify(openAIWireTools(toChatTools(tools))))
}

/** 把持久化的 chat 能力投影为 Agent 运行时消费的能力字段。 */
function chatCapabilitiesOf(chat: ProviderCapabilitiesChat | undefined): AgentProviderCapabilities {
  return {
    ...(chat?.maxOutputTokens === undefined ? {} : { maxOutputTokens: chat.maxOutputTokens }),
    ...(chat?.contextWindowTokens === undefined ? {} : { contextWindowTokens: chat.contextWindowTokens })
  }
}

/** A bounded process-local model cache; active runs keep their own calibration snapshot. */
function createToolCapabilities() {
  const ratios = new Map<string, number>()
  return (adapter: string, model: { connectionId: string; modelId: string }): AgentProviderCapabilities => {
    if (adapter !== 'openai-compatible') return {}
    const key = JSON.stringify([model.connectionId, model.modelId])
    return {
      estimateToolTokens: estimateOpenAITools,
      inputTokenEstimateRatio: ratios.get(key) ?? 1,
      recordInputTokenEstimateRatio(ratio) {
        if (!Number.isFinite(ratio) || ratio <= 0) return
        const previous = ratios.get(key)
        const observed = Math.min(4, Math.max(0.25, ratio))
        ratios.delete(key)
        ratios.set(key, previous === undefined ? observed : previous * 0.75 + observed * 0.25)
        if (ratios.size > 128) ratios.delete(ratios.keys().next().value!)
      }
    }
  }
}

/** 把 Provider 通道的 usage 归一到 Agent 运行时口径，保留缓存命中子集。 */
function agentUsageOf(usage: ChatUsage | null | undefined): ProviderChatResult['usage'] {
  if (!usage) return null
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...(usage.cachedInputTokens === undefined ? {} : { cachedInputTokens: usage.cachedInputTokens })
  }
}

type ProviderCapabilitiesChat = NonNullable<
  ReturnType<ProviderConnectionService['resolveModel']>['capabilities']['chat']
>

/**
 * 宿主侧 Provider 网关：只做 Agent 聊天协议与 Provider 聊天协议的映射，
 * 并把每次调用归集到 provider_invocations。工具集合由调用方随请求传入，网关不另行发现。
 */
export function createServerProviderGateway(input: {
  registry: ProviderRegistry
  connections: ProviderConnectionService
  invocations: ProviderInvocationService
  clock: Clock
  onInvocation?: (input: { runId: string; invocationId: string }) => void
}): AgentProviderGateway {
  const toolCapabilitiesOf = createToolCapabilities()
  return {
    async capabilities(capabilityInput) {
      const { connectionId, modelId } = capabilityInput
      const selection = input.connections.resolveModel(connectionId, 'chat', modelId)
      return {
        ...chatCapabilitiesOf(selection.capabilities.chat),
        ...toolCapabilitiesOf(selection.adapter, capabilityInput)
      }
    },
    async chat(request: ProviderChatInput): Promise<ProviderChatResult> {
      const requireVision = request.messages.some((message) => (message.images?.length ?? 0) > 0)
      const messages = request.messages.map(toChatMessage)
      const tools = toChatTools(request.tools)
      const startedAt = input.clock.now()
      // 模型解析也可能失败，且发生在归集行创建之前；解析与调用共用同一条错误映射。
      let invocationId: string | null = null
      try {
        const selection = input.connections.resolveModel(request.connectionId, 'chat', request.modelId, {
          requireVision
        })
        const provider = await input.registry.chat(selection.providerConnectionId, selection)
        invocationId = input.invocations.start({
          connectionId: request.connectionId,
          // 归集表只接受既有业务用途；已知 definition 归入其业务用途，其余按通用聊天记录。
          purpose: invocationPurpose(request.definitionId),
          requestHash: hashCanonical({
            runId: request.runId,
            stepIndex: request.stepIndex,
            connectionId: request.connectionId,
            modelId: request.modelId,
            messages: serializableMessages(request.messages),
            tools: request.tools,
            maxTokens: request.maxTokens,
            responseFormat: request.responseFormat
          }),
          model: request.modelId
        })
        input.onInvocation?.({ runId: request.runId, invocationId })
        const providerRequest = {
          messages,
          maxTokens: request.maxTokens,
          ...(request.responseFormat ? { responseFormat: request.responseFormat } : {}),
          ...(tools.length > 0 ? { tools } : {})
        }
        const providerContext = {
          requestId: `${request.runId}:${request.stepIndex}`,
          signal: request.signal,
          timeoutMs: 180_000
        }
        let result: ChatResult
        if (provider.generateStream) {
          let completed: ChatResult | null = null
          for await (const event of provider.generateStream(providerRequest, providerContext)) {
            if (event.type === 'text_delta') {
              // 中断后不再推送展示片段；最终结果仍以 completed 为准。
              if (!request.signal.aborted) request.onDelta?.(event.text)
              continue
            }
            if (event.type === 'reasoning_delta') {
              if (!request.signal.aborted) request.onReasoningDelta?.(event.text)
              continue
            }
            completed = event.result
          }
          if (completed === null) {
            throw new ProviderError(
              'PROVIDER_INVALID_RESPONSE',
              'provider stream ended without a completed result'
            )
          }
          result = completed
        } else {
          result = await provider.generate(providerRequest, providerContext)
          // 无流式能力时只在完成后回调一次全文，调用方无需区分来源。
          if (result.text.length > 0 && !request.signal.aborted) request.onDelta?.(result.text)
        }
        input.invocations.succeed(invocationId, {
          latencyMs: input.clock.now() - startedAt,
          inputUnits: result.usage?.inputTokens ?? null,
          outputUnits: result.usage?.outputTokens ?? null,
          cachedInputUnits: result.usage?.cachedInputTokens ?? null
        })
        return {
          text: result.text,
          toolCalls: result.toolCalls ?? [],
          usage: agentUsageOf(result.usage),
          providerRequestId: result.providerRequestId,
          ...(result.finishReason === undefined ? {} : { finishReason: result.finishReason })
        }
      } catch (error) {
        if (invocationId) {
          input.invocations.fail(
            invocationId,
            (error as { code?: string }).code ?? 'SYS_INTERNAL',
            input.clock.now() - startedAt,
            providerFailureDetail(error)
          )
        }
        // 稳定的业务/Provider 错误码必须穿过循环到达业务层；普通异常仍收敛为 AGENT_PROVIDER_FAILED。
        if (error instanceof ProviderError || error instanceof AppError) {
          throw new AgentRuntimeError(error.code, providerErrorDetails(error, request.runId))
        }
        throw error
      }
    }
  }
}
