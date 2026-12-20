import { createLive2DRigDocumentState, markRigBound } from '@agent2live/contracts'
import sharp from 'sharp'
import type { RigPreviewAdapter, RigPreviewRenderInput, RigPreviewRenderResult } from './preview-adapter'
import type { AssetService } from '../../../platform/services/assets'

export const FAKE_RIG_PREVIEW_MODEL = 'fake-rig-preview@1.0.0'

export interface FakeRigPreviewDeps {
  assets: Pick<AssetService, 'ingestGenerated'>
}

function previewBytes(tint: { r: number; g: number; b: number }): Promise<Buffer> {
  return sharp({
    create: {
      width: 320,
      height: 480,
      channels: 4,
      background: { ...tint, alpha: 1 }
    }
  })
    .png({ compressionLevel: 9 })
    .toBuffer()
}

/**
 * CI 的绑定预览不启动 PSD2Live：前后两张固定图片按本次运行登记为预览资产，
 * 候选仍走与真实适配器一致的登记与接受路径，图片内容不参与业务判断。
 */
export function createFakeRigPreview(deps: FakeRigPreviewDeps): RigPreviewAdapter {
  return {
    async bind(_versionId, layerHash) {
      return markRigBound(createLive2DRigDocumentState(), layerHash)
    },
    async availability() {
      return { available: true, reason: null }
    },
    async render(input: RigPreviewRenderInput): Promise<RigPreviewRenderResult> {
      if (input.signal.aborted) throw new Error('aborted')
      const sourceRef = `fake-rig-preview:${input.runId}`
      const before = await deps.assets.ingestGenerated({
        bytes: await previewBytes({ r: 232, g: 240, b: 248 }),
        mimeType: 'image/png',
        sourceRef,
        modelRef: FAKE_RIG_PREVIEW_MODEL
      })
      const after = await deps.assets.ingestGenerated({
        bytes: await previewBytes({ r: 210, g: 228, b: 244 }),
        mimeType: 'image/png',
        sourceRef,
        modelRef: FAKE_RIG_PREVIEW_MODEL
      })
      return {
        beforeAssetIds: [before.asset.id],
        afterAssetIds: [after.asset.id],
        previewUrls: [`fake-rig-preview://${before.asset.id}`, `fake-rig-preview://${after.asset.id}`]
      }
    }
  }
}
