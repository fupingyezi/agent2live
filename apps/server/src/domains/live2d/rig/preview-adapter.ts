/**
 * 隔离 PSD2Live 预览：为一次候选操作渲染修改前与修改后两张图，只登记资产 id 与 URL。
 * 不是工具本身——`rig.preview_proposals` 把这里的适配器注入进来。
 */
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  live2dLayerDocumentStateSchema,
  type Live2DRigDocumentState,
  type RigOperation
} from '@agent2live/contracts'
import { AppError } from '../../../platform/errors'
import type { AssetService } from '../../../platform/services/assets'
import type { BlobStore } from '../../../platform/services/blobs'
import type { Live2DDocumentService } from '../documents'
import { composeLayerDocumentPsd } from '../layers/compose-psd'
import type { PsdAssetService } from '../layers/psd-assets'
import { connectPsd2Live, type Psd2LiveClient } from './psd2live-client'
import type { BinderWorkerConfig, BinderWorkerLease } from './worker-manager'

export const RIG_PREVIEW_MAX_IMAGES = 8

export const RIG_PREVIEW_MAX_URLS = 8

const PREVIEW_TIMEOUT_MS = 60_000

const PREVIEW_MAX_DEPTH = 6

const PREVIEW_MAX_IMAGE_BYTES = 4 * 1024 * 1024

export interface RigPreviewRenderInput {
  runId: string
  documentId: string
  projectVersionId: string
  state: Live2DRigDocumentState
  operations: readonly RigOperation[]
  signal: AbortSignal
}

/** 预览结果只保留有界资产引用与 URL；图内字节一律先入库再返回 id。 */
export interface RigPreviewRenderResult {
  beforeAssetIds: string[]
  afterAssetIds: string[]
  previewUrls: string[]
}

export interface RigPreviewAvailability {
  available: boolean
  reason: string | null
}

export interface RigPreviewAdapter {
  /** 预览能力由适配器声明；未声明时按可用处理，供测试替身保持兼容。 */
  availability?(): Promise<RigPreviewAvailability>
  render(input: RigPreviewRenderInput): Promise<RigPreviewRenderResult>
}

interface ExtractedPreview {
  images: Array<{ mimeType: string; bytes: Buffer }>
  urls: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function dataUriBytes(value: string): { mimeType: string; bytes: Buffer } | null {
  if (!value.startsWith('data:image/')) return null
  const comma = value.indexOf(',')
  if (comma < 0) return null
  const header = value.slice(5, comma)
  const base64 = value.slice(comma + 1)
  const mimeType = header.split(';')[0] ?? ''
  if (!mimeType.startsWith('image/')) return null
  try {
    const bytes = Buffer.from(base64, 'base64')
    if (bytes.byteLength === 0 || bytes.byteLength > PREVIEW_MAX_IMAGE_BYTES) return null
    return { mimeType, bytes }
  } catch {
    return null
  }
}

/**
 * PSD2Live 预览载荷没有统一图片字段；这里只接受明确的图片 mime 与 data URI/base64，
 * 其余对象仅收集有界 URL。无法识别的结构按没有预览处理，不猜测字节来源。
 */
function collectPreview(value: unknown, depth: number, out: ExtractedPreview): void {
  if (depth > PREVIEW_MAX_DEPTH || out.images.length >= RIG_PREVIEW_MAX_IMAGES * 2) return
  if (typeof value === 'string') {
    const image = dataUriBytes(value)
    if (image !== null) out.images.push(image)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) collectPreview(item, depth + 1, out)
    return
  }
  if (!isRecord(value)) return
  if (typeof value['url'] === 'string' && out.urls.length < RIG_PREVIEW_MAX_URLS) {
    const url = value['url']
    if (url.startsWith('https://') || url.startsWith('http://')) out.urls.push(url.slice(0, 500))
  }
  const mimeType = [value['mimeType'], value['mediaType'], value['media_type']].find(
    (entry): entry is string => typeof entry === 'string' && entry.startsWith('image/')
  )
  const raw = [value['base64'], value['data']].find(
    (entry): entry is string => typeof entry === 'string' && entry.length > 0
  )
  if (mimeType !== undefined && raw !== undefined) {
    const fromUri = dataUriBytes(raw)
    if (fromUri !== null) {
      out.images.push(fromUri)
    } else {
      try {
        const bytes = Buffer.from(raw, 'base64')
        if (bytes.byteLength > 0 && bytes.byteLength <= PREVIEW_MAX_IMAGE_BYTES) {
          out.images.push({ mimeType, bytes })
        }
      } catch {
        // 非法 base64 不进入预览证据；同一载荷里的其它图片仍然可用。
      }
    }
  }
  for (const entry of Object.values(value)) collectPreview(entry, depth + 1, out)
}

export interface Psd2LiveRigPreviewDeps {
  documents: Pick<Live2DDocumentService, 'listVersionDocuments'>
  psdAssets: Pick<PsdAssetService, 'get'>
  blobs: Pick<BlobStore, 'openRead'>
  assets: Pick<AssetService, 'ingestGenerated' | 'openContent'>
  workers: { ensure(config: BinderWorkerConfig): Promise<BinderWorkerLease> }
  workRoot: string
  connect?: (lease: BinderWorkerLease) => Promise<Psd2LiveClient>
  callTimeoutMs?: number
}

async function ingestImages(
  deps: Pick<Psd2LiveRigPreviewDeps, 'assets'>,
  documentId: string,
  extracted: ExtractedPreview,
  modelRef: string
): Promise<{ assetIds: string[]; urls: string[] }> {
  const assetIds: string[] = []
  for (const image of extracted.images.slice(0, RIG_PREVIEW_MAX_IMAGES)) {
    const ingested = await deps.assets.ingestGenerated({
      bytes: image.bytes,
      mimeType: image.mimeType,
      sourceRef: `live2d-rig-preview:${documentId}`,
      modelRef
    })
    assetIds.push(ingested.asset.id)
  }
  return { assetIds, urls: extracted.urls.slice(0, RIG_PREVIEW_MAX_URLS) }
}

/**
 * 隔离 PSD2Live 预览：每次渲染使用独立工作目录与项目，导入当前绑定 PSD 后
 * 分别渲染原状态与候选操作。进程、项目与临时文件都在调用结束时释放。
 */
export function createPsd2LiveRigPreview(deps: Psd2LiveRigPreviewDeps): RigPreviewAdapter {
  const connect =
    deps.connect ?? ((lease: BinderWorkerLease) => connectPsd2Live({ url: lease.url, token: lease.token }))
  const timeoutMs = deps.callTimeoutMs ?? PREVIEW_TIMEOUT_MS
  return {
    // PSD2Live 3.4.0 没有绑定应用/预览协议；生产适配器在启动运行前就声明不可用。
    async availability(): Promise<RigPreviewAvailability> {
      return { available: false, reason: 'preview_unsupported' }
    },
    async render(input): Promise<RigPreviewRenderResult> {
      if (input.signal.aborted) {
        throw new AppError('LIVE2D_BINDER_CANCELLED', { step: 'preview' })
      }
      const layerDocument = deps.documents
        .listVersionDocuments(input.projectVersionId)
        .find((document) => document.kind === 'layers')
      const layerState =
        layerDocument === undefined ? null : live2dLayerDocumentStateSchema.safeParse(layerDocument.state)
      const psdAssetId =
        layerState !== null && layerState.success ? layerState.data.bindingReadyPsdAssetId : null
      if (psdAssetId === null) {
        throw new AppError('LIVE2D_BINDER_UNAVAILABLE', { reason: 'no_binding_ready_psd' })
      }
      const composed =
        layerState !== null && layerState.success
          ? await composeLayerDocumentPsd({ assets: deps.assets }, layerState.data)
          : null
      const psdBytes = composed ?? deps.blobs.openRead(deps.psdAssets.get(psdAssetId).sha256)
      await mkdir(deps.workRoot, { recursive: true, mode: 0o700 })
      const runDir = await mkdtemp(join(deps.workRoot, 'rig-preview-'))
      let lease: BinderWorkerLease | null = null
      let client: Psd2LiveClient | null = null
      try {
        const psdPath = join(runDir, 'input.psd')
        await writeFile(psdPath, psdBytes)
        lease = await deps.workers.ensure({ workDir: runDir })
        client = await connect(lease)
        const imported = await client.importPsd(
          { path: psdPath, discardUnsaved: true },
          { signal: input.signal, timeoutMs, waitTimeoutMs: timeoutMs }
        )
        const beforeExtracted: ExtractedPreview = { images: [], urls: [] }
        collectPreview(
          await client.previewProposals(
            { project_id: imported.projectId, state: imported.state },
            { signal: input.signal, timeoutMs }
          ),
          0,
          beforeExtracted
        )
        const afterExtracted: ExtractedPreview = { images: [], urls: [] }
        collectPreview(
          await client.previewProposals(
            {
              project_id: imported.projectId,
              state: imported.state,
              operations: [...input.operations]
            },
            { signal: input.signal, timeoutMs }
          ),
          0,
          afterExtracted
        )
        const modelRef = `psd2live-preview@${client.serverInfo().version || 'unknown'}`
        const before = await ingestImages(deps, input.documentId, beforeExtracted, modelRef)
        const after = await ingestImages(deps, input.documentId, afterExtracted, modelRef)
        return {
          beforeAssetIds: before.assetIds,
          afterAssetIds: after.assetIds,
          previewUrls: [...new Set([...before.urls, ...after.urls])].slice(0, RIG_PREVIEW_MAX_URLS)
        }
      } finally {
        if (client !== null) await client.close().catch(() => undefined)
        if (lease !== null) await lease.release().catch(() => undefined)
        await rm(runDir, { recursive: true, force: true }).catch(() => undefined)
      }
    }
  }
}
