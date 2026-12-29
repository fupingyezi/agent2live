/** 立绘项目功能区的模型侧工具：按冻结的提示词与参考图生成候选图。 */
import { z } from 'zod'
import { artworkGenerationResultSchema, newId } from '@agent2live/contracts'
import { staticToolUI, AgentRuntimeError, defineTool, type ToolContext } from '@agent2live/agent-runtime'
import { ProviderError } from '@agent2live/providers'
import { ARTWORK_IMAGE_GENERATE_ID } from './agent-definitions'
import { buildGenerationRequest, type PreparedGeneration } from '../generation-request'
import { AppError } from '../../../platform/errors'
import type { AssetService } from '../../../platform/services/assets'
import type { Clock } from '../../../platform/services/clock'
import type { GenerationService } from '../services/generations'
import type { ProviderConnectionService } from '../../provider'
import type { ProviderInvocationService } from '../../provider'
import type { ProviderRegistry } from '../../provider'
import { providerFailureDetail, providerFailureMessage } from '../../provider'
import { generateValidatedImages } from '../../../application/agent/image-provider'

export interface ArtworkImageGenerationToolDeps {
  assets: Pick<AssetService, 'openContent'>
  connections: Pick<ProviderConnectionService, 'getRow'>
  registry: Pick<ProviderRegistry, 'image'>
  invocations: Pick<ProviderInvocationService, 'start' | 'succeed' | 'fail'>
  generations: Pick<
    GenerationService,
    'createAgentRecord' | 'completeAgentGeneration' | 'failAgentGeneration'
  >
  clock: Clock
}

export function createArtworkImageGenerationTool(input: ArtworkImageGenerationToolDeps) {
  return defineTool({
    id: ARTWORK_IMAGE_GENERATE_ID,
    ui: staticToolUI('other', '生成图片'),
    version: '1.0.0',
    description: 'Generate artwork candidates from the frozen prompt and reference snapshot.',
    inputSchema: z.object({ generation: z.unknown() }).strict(),
    outputSchema: artworkGenerationResultSchema,
    sideEffect: 'external',
    approval: 'never',
    timeoutMs: 150_000,
    maxOutputBytes: 64 * 1024,
    concurrency: 'exclusive',
    execute: async ({ generation }, context) => {
      try {
        return await runGeneration(input, generation, context)
      } catch (error) {
        throw toolError(error)
      }
    }
  })
}

/** 工具边界只放行稳定错误码：Provider 的 HTTP 状态与上游 code 随诊断细节保留，未知异常原样交给运行时阻断。 */
function toolError(error: unknown): unknown {
  if (error instanceof AgentRuntimeError) return error
  if (error instanceof ProviderError) {
    return new AgentRuntimeError(error.code, {
      providerStatus: error.providerStatus,
      providerCode: error.providerCode
    })
  }
  if (error instanceof AppError) return new AgentRuntimeError(error.code, error.details)
  return error
}

async function runGeneration(
  input: ArtworkImageGenerationToolDeps,
  generation: unknown,
  context: ToolContext
) {
  const request = buildGenerationRequest(generation as PreparedGeneration, newId('generation'))
  const connection = input.connections.getRow(request.providerConnectionId)
  if (!connection.enabled) {
    throw new AppError('PROVIDER_NOT_CONFIGURED', { connectionId: connection.id })
  }
  const provider = await input.registry.image(connection.id, request.model)
  const planned = new Map(request.references.requested.map((reference) => [reference.assetId, reference]))
  const references = request.referenceAssetIds.map((assetId) => {
    const opened = input.assets.openContent(assetId)
    const reference = planned.get(assetId)
    if (!reference) {
      throw new AppError('SYS_INTERNAL', { reason: 'sent reference missing from plan' })
    }
    return {
      mimeType: opened.asset.mediaType,
      data: opened.bytes,
      role: reference.role,
      weight: reference.weight,
      note: reference.note
    }
  })
  const ids = { requestId: context.runId, traceId: context.runId }
  input.generations.createAgentRecord(request, context.runId, ids)
  const startedAt = input.clock.now()
  const invocationId = input.invocations.start({
    connectionId: connection.id,
    purpose: 'image.generate',
    requestHash: request.requestHash,
    model: request.model.modelId
  })
  try {
    const providerResult = await generateValidatedImages({
      provider,
      request: {
        prompt: request.compiled.prompt,
        ...(request.compiled.negativePrompt ? { negativePrompt: request.compiled.negativePrompt } : {}),
        referenceImages: references,
        count: request.count,
        size: request.size,
        ...(request.seed === null ? {} : { seed: request.seed })
      },
      context: {
        requestId: context.runId,
        signal: context.signal,
        timeoutMs: 120_000
      }
    })
    input.invocations.succeed(invocationId, {
      latencyMs: input.clock.now() - startedAt
    })
    if (context.signal.aborted) {
      input.generations.failAgentGeneration(request.generationId, 'AGENT_RUN_CANCELLED')
      throw new AppError('AGENT_RUN_CANCELLED')
    }
    return await input.generations.completeAgentGeneration(request, providerResult, context.runId)
  } catch (error) {
    const code =
      error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
        ? error.code
        : 'SYS_INTERNAL'
    input.invocations.fail(invocationId, code, input.clock.now() - startedAt, providerFailureDetail(error))
    input.generations.failAgentGeneration(
      request.generationId,
      code,
      providerFailureMessage(error, code),
      providerFailureDetail(error)
    )
    throw error
  }
}
