import { targetRequirementsSchema, type TargetRequirements } from '@agent2live/contracts'
import type { GenerateCallback, ReadyArtGenerationResult } from './agent-tools'
import { AppError } from '../../../platform/errors'
import { requireImageSelection, portraitImageSize } from '../image-selection'
import type { AssetService } from '../../../platform/services/assets'
import type { ProviderConnectionService } from '../../provider'
import type { ProviderRegistry } from '../../provider'
import type { Live2DDocumentService } from '../documents'
import { preparationPlanHashOfState, readPreparationPlan, type PreparationSpec } from './planner'
import { generateValidatedImages } from '../../../application/agent/image-provider'

export const READY_ART_SOURCE_REF_PREFIX = 'live2d-ready-art'

/** 生成来源标识是候选资产的本轮归属证据，收尾据此拒绝外部或复用的资产。 */
export function readyArtSourceRef(runId: string): string {
  return `${READY_ART_SOURCE_REF_PREFIX}:${runId}`
}

export interface ReadyArtGenerateCallbackDeps {
  documents: Pick<Live2DDocumentService, 'listVersionDocuments'>
  assets: Pick<AssetService, 'openContent' | 'ingestGenerated'>
  connections: Pick<ProviderConnectionService, 'list' | 'resolveModel'>
  registry: Pick<ProviderRegistry, 'image'>
  sourceArtworkAssetId(projectVersionId: string): string
}

function planPrompt(plan: PreparationSpec, target: TargetRequirements): string {
  const blocks = plan.promptBlocks.map((block) => `${block.category}: ${block.text}`)
  const lines = [
    '生成一张可直接用于 Live2D 分层的单角色立绘。',
    `必须保持的身份特征：${plan.identityAnchors.join('、')}`,
    ...blocks
  ]
  const notes = target.notes?.trim()
  if (notes !== undefined && notes.length > 0) lines.push(`目标备注：${notes}`)
  return lines.join('\n')
}

function planNegativePrompt(plan: PreparationSpec): string {
  return plan.negativeRules.join('; ')
}

/**
 * 生成回调是 image.generate 的唯一实现：它在共享运行内解析图像 Provider，
 * 以来源立绘作为身份参考，并把返回图片按内容寻址入库后才交给模型。
 * 单个运行只允许一张图片，候选数量由宿主拆分运行控制。
 */
export function createReadyArtGenerateCallback(input: ReadyArtGenerateCallbackDeps): GenerateCallback {
  return async (value, context) => {
    if (context.signal.aborted) throw new Error('aborted')
    const count = value.count ?? 1
    if (count !== 1) {
      throw new AppError('REQUEST_INVALID', { reason: 'ready art generates exactly one image' })
    }
    const document = input.documents
      .listVersionDocuments(value.projectVersionId)
      .find((candidate) => candidate.kind === 'preparation')
    if (document === undefined) {
      throw new AppError('SYS_INTERNAL', { reason: 'preparation document is missing' })
    }
    const planHash = preparationPlanHashOfState(document.state)
    const plan = readPreparationPlan(document.state)
    if (planHash === null || plan === null || planHash !== value.planHash) {
      throw new AppError('REQUEST_INVALID', { reason: 'planHash does not match the frozen plan' })
    }
    const target = targetRequirementsSchema.safeParse(document.state.target)
    if (!target.success) {
      throw new AppError('REQUEST_INVALID', { reason: 'preparation target missing' })
    }
    const selection = requireImageSelection(input.connections)
    const provider = await input.registry.image(selection.providerConnectionId, selection)
    const artwork = input.assets.openContent(input.sourceArtworkAssetId(value.projectVersionId))
    const result = await generateValidatedImages({
      provider,
      request: {
        prompt: planPrompt(plan, target.data),
        negativePrompt: planNegativePrompt(plan),
        referenceImages: [
          {
            mimeType: artwork.asset.mediaType,
            data: artwork.bytes,
            role: 'identity_reference'
          }
        ],
        count: 1,
        size: portraitImageSize(selection, target.data.bodyRange === 'full_body' ? 'full_body' : 'other')
      },
      context: { requestId: context.runId, signal: context.signal }
    })
    const candidates: ReadyArtGenerationResult['candidates'] = []
    for (const image of result.images) {
      const ingested = await input.assets.ingestGenerated({
        bytes: image.data,
        mimeType: image.mimeType,
        sourceRef: readyArtSourceRef(context.runId),
        modelRef: result.model
      })
      candidates.push({
        assetId: ingested.asset.id,
        width: ingested.asset.width ?? image.width,
        height: ingested.asset.height ?? image.height
      })
    }
    return {
      schemaVersion: 'live2d-ready-art-generation/1',
      candidates,
      providerVersion: result.model
    }
  }
}
