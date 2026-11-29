import { targetRequirementsSchema, type TargetRequirements } from '@agent2live/contracts'
import type { GenerateCallback, ReadyArtGenerationResult } from '../../agent/tools/live2d-preparation'
import { AppError } from '../../errors'
import type { AssetService } from '../../services/assets'
import type { ProviderConnectionService } from '../../services/provider-connections'
import type { ProviderRegistry } from '../../services/provider-registry'
import type { Live2DDocumentService } from '../documents'
import { preparationPlanHashOfState, readPreparationPlan, type PreparationSpec } from './planner'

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

const FULL_BODY_SIZE = '1024x1792'

const COMPACT_SIZE = '512x896'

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

function imageSizeFor(target: TargetRequirements): string {
  return target.bodyRange === 'full_body' ? FULL_BODY_SIZE : COMPACT_SIZE
}

/** 图像 Provider 选择与聊天 Provider 解耦：没有图能力的启用连接被跳过。 */
function requireImageSelection(connections: Pick<ProviderConnectionService, 'list' | 'resolveModel'>) {
  for (const connection of connections.list()) {
    if (!connection.enabled) continue
    try {
      return connections.resolveModel(connection.id, 'image')
    } catch {
      // 没有图像模型的连接不参与选择；继续尝试下一个启用连接。
    }
  }
  throw new AppError('LIVE2D_AUDIT_PROVIDER_UNAVAILABLE', { reason: 'NO_IMAGE_PROVIDER' })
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
    const result = await provider.generate(
      {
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
        size: imageSizeFor(target.data)
      },
      { requestId: context.runId, signal: context.signal }
    )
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
