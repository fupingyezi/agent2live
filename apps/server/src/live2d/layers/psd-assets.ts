import type Database from 'better-sqlite3'
import {
  newId,
  psdImportMetadataSchema,
  sha256Hex,
  type PsdAssetDto,
  type PsdImportLayer
} from '@agent2live/contracts'
import { AppError } from '../../errors'
import type { AssetService } from '../../services/assets'
import type { BlobStore } from '../../services/blobs'
import type { Clock } from '../../services/clock'
import { PSD_LIMITS, type PsdLimits } from './psd-limits'
import type { ParsedPsd } from './psd-parser'
import { parsePsdInWorker } from './psd-worker-client'

export interface PsdParseInput {
  bytes: Buffer
  limits: PsdLimits
}

export type PsdParse = (input: PsdParseInput) => Promise<ParsedPsd>

export interface PsdAssetServiceDeps {
  db: Database.Database
  blobs: BlobStore
  assets: AssetService
  clock: Clock
  parse?: PsdParse
}

interface PsdAssetRow {
  id: string
  sha256: string
  byte_size: number
  storage_key: string
  width: number
  height: number
  layer_count: number
  metadata_json: string
  created_at: number
}

const MAX_ORIGINAL_NAME_LENGTH = 255

const PREVIEW_MODEL_REF = 'psd-parser@1'

function invalidPsd(reason: string): AppError {
  return new AppError('LIVE2D_PSD_INVALID', { reasons: [reason.slice(0, 120)] })
}

function validateOriginalName(originalName: string): string {
  if (originalName.length === 0 || originalName.length > MAX_ORIGINAL_NAME_LENGTH) {
    throw invalidPsd(`original file name must be 1-${MAX_ORIGINAL_NAME_LENGTH} characters`)
  }
  if (originalName.includes('/') || originalName.includes('\\') || originalName.includes('\0')) {
    throw invalidPsd('original file name must not contain a path separator')
  }
  if (!originalName.toLowerCase().endsWith('.psd')) {
    throw invalidPsd('file extension must be .psd')
  }
  return originalName
}

function isUniqueViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false
  return String((error as { code: unknown }).code).startsWith('SQLITE_CONSTRAINT')
}

function toPsdAssetDto(row: PsdAssetRow): PsdAssetDto {
  return {
    id: row.id,
    sha256: row.sha256,
    byteSize: row.byte_size,
    width: row.width,
    height: row.height,
    layerCount: row.layer_count,
    metadata: psdImportMetadataSchema.parse(JSON.parse(row.metadata_json)),
    createdAt: row.created_at
  }
}

/**
 * PSD 资产以 sha256 去重：原始字节只进内容寻址存储，SQLite 保存解析后的图层描述。
 * 预览资产通过既有素材服务落库，并带上回到 PSD 资产的 sourceRef 作为来源证据。
 */
export class PsdAssetService {
  private readonly parse: PsdParse

  constructor(private readonly deps: PsdAssetServiceDeps) {
    this.parse = deps.parse ?? ((input) => parsePsdInWorker({ bytes: input.bytes, limits: input.limits }))
  }

  async ingest(input: { bytes: Buffer; originalName: string }): Promise<PsdAssetDto> {
    const originalName = validateOriginalName(input.originalName)
    const bytes = Buffer.isBuffer(input.bytes) ? input.bytes : Buffer.from(input.bytes)
    if (bytes.length === 0) throw invalidPsd('empty PSD file')
    if (bytes.length > PSD_LIMITS.maxBytes) {
      throw new AppError('LIVE2D_PSD_LIMIT_EXCEEDED', {
        limit: 'bytes',
        value: bytes.length,
        max: PSD_LIMITS.maxBytes
      })
    }
    if (bytes.subarray(0, 4).toString('ascii') !== '8BPS') {
      throw invalidPsd('missing 8BPS signature')
    }
    // 先按内容 hash 去重再解析：解析失败不会留下只有字节没有元数据的孤儿 blob。
    const sha256 = sha256Hex(bytes)
    const existing = this.findBySha256(sha256)
    if (existing) return existing
    const parsed = await this.parse({ bytes, limits: PSD_LIMITS })
    const blob = this.deps.blobs.put(bytes)
    const id = newId('live2dPsdAsset')
    const sourceRef = `live2d-psd:${id}`
    const layers: PsdImportLayer[] = []
    for (const layer of parsed.layers) {
      const preview = await this.deps.assets.ingestGenerated({
        bytes: layer.preview,
        mimeType: 'image/png',
        sourceRef,
        modelRef: PREVIEW_MODEL_REF
      })
      layers.push({
        id: layer.id,
        name: layer.name,
        kind: layer.kind,
        visible: layer.visible,
        opacity: layer.opacity,
        blendMode: layer.blendMode,
        left: layer.bounds.left,
        top: layer.bounds.top,
        right: layer.bounds.right,
        bottom: layer.bounds.bottom,
        previewAssetId: preview.asset.id
      })
    }
    const composite = await this.deps.assets.ingestGenerated({
      bytes: parsed.compositePreview,
      mimeType: 'image/png',
      sourceRef,
      modelRef: PREVIEW_MODEL_REF
    })
    const metadata = psdImportMetadataSchema.parse({
      schemaVersion: parsed.metadata.schemaVersion,
      originalName,
      layers,
      compositePreviewAssetId: composite.asset.id
    })
    const now = this.deps.clock.now()
    try {
      this.deps.db
        .prepare(
          `insert into live2d_psd_assets
           (id, sha256, byte_size, storage_key, width, height, layer_count, metadata_json, created_at)
           values (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          blob.sha256,
          blob.byteSize,
          blob.storageKey,
          parsed.width,
          parsed.height,
          parsed.layerCount,
          JSON.stringify(metadata),
          now
        )
    } catch (error) {
      if (isUniqueViolation(error)) {
        const raced = this.findBySha256(blob.sha256)
        if (raced) return raced
      }
      throw error
    }
    return {
      id,
      sha256: blob.sha256,
      byteSize: blob.byteSize,
      width: parsed.width,
      height: parsed.height,
      layerCount: parsed.layerCount,
      metadata,
      createdAt: now
    }
  }

  get(id: string): PsdAssetDto {
    const row = this.deps.db.prepare('select * from live2d_psd_assets where id = ?').get(id) as
      | PsdAssetRow
      | undefined
    if (!row) throw new AppError('RESOURCE_NOT_FOUND', { resource: 'live2dPsdAsset' })
    return toPsdAssetDto(row)
  }

  private findBySha256(sha256: string): PsdAssetDto | null {
    const row = this.deps.db.prepare('select * from live2d_psd_assets where sha256 = ?').get(sha256) as
      | PsdAssetRow
      | undefined
    return row ? toPsdAssetDto(row) : null
  }
}
