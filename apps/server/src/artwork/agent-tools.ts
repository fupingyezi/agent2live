/** 立绘项目功能区的模型侧工具：按冻结的提示词与参考图生成候选图。 */
import { z } from 'zod'
import { artworkGenerationResultSchema, newId } from '@agent2live/contracts'
import { defineTool } from '@agent2live/agent-runtime'
import { ARTWORK_IMAGE_GENERATE_ID } from './agent-definitions'
import { buildGenerationRequest, type PreparedGeneration } from '../generation/request'
import { AppError } from '../platform/errors'
import type { AssetService } from '../platform/services/assets'
import type { Clock } from '../platform/services/clock'
import type { GenerationService } from '../services/generations'
import type { ProviderConnectionService } from '../services/provider-connections'
import type { ProviderInvocationService } from '../services/provider-invocations'
import type { ProviderRegistry } from '../services/provider-registry'
import { providerFailureDetail, providerFailureMessage } from '../services/provider-diagnostics'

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
  return defineTool(
    {
      id: ARTWORK_IMAGE_GENERATE_ID,
      version: '1.0.0',
      description: 'Generate artwork candidates from the frozen prompt and reference snapshot.',
      inputSchema: z.object({ generation: z.unknown() }).strict(),
      outputSchema: artworkGenerationResultSchema,
      sideEffect: 'external',
      approval: 'never',
      timeoutMs: 150_000,
      maxOutputBytes: 64 * 1024,
      concurrency: 'exclusive'
    },
    async ({ generation }, context) => {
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
        const providerResult = await provider.generate(
          {
            prompt: request.compiled.prompt,
            ...(request.compiled.negativePrompt ? { negativePrompt: request.compiled.negativePrompt } : {}),
            referenceImages: references,
            count: request.count,
            size: request.size,
            ...(request.seed === null ? {} : { seed: request.seed })
          },
          {
            requestId: context.runId,
            signal: context.signal,
            timeoutMs: 120_000
          }
        )
        input.invocations.succeed(invocationId, {
          latencyMs: input.clock.now() - startedAt
        })
        if (context.signal.aborted) {
          input.generations.failAgentGeneration(request.generationJobId, 'AGENT_RUN_CANCELLED')
          throw new AppError('AGENT_RUN_CANCELLED')
        }
        return await input.generations.completeAgentGeneration(request, providerResult, context.runId)
      } catch (error) {
        const code =
          error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
            ? error.code
            : 'SYS_INTERNAL'
        input.invocations.fail(
          invocationId,
          code,
          input.clock.now() - startedAt,
          providerFailureDetail(error)
        )
        input.generations.failAgentGeneration(
          request.generationJobId,
          code,
          providerFailureMessage(error, code),
          providerFailureDetail(error)
        )
        throw error
      }
    }
  )
}
