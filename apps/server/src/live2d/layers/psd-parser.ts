import { deflateSync } from 'node:zlib'
import {
  decodeLayerPixels,
  getCompositeImageData,
  initializeCanvas,
  readPsd,
  type Layer,
  type PixelData,
  type Psd
} from 'ag-psd'
import { PSD_IMPORT_SCHEMA_VERSION, type PsdLayerKind } from '@agent2live/contracts'

export interface PsdLimits {
  maxBytes: number
  maxLayers: number
  maxWidth: number
  maxHeight: number
  maxDecodedPixels: number
}

export const PSD_LIMITS: PsdLimits = {
  maxBytes: 209_715_200,
  maxLayers: 256,
  maxWidth: 8192,
  maxHeight: 8192,
  maxDecodedPixels: 268_435_456
}

export type PsdParseErrorCode = 'LIVE2D_PSD_INVALID' | 'LIVE2D_PSD_LIMIT_EXCEEDED' | 'LIVE2D_PSD_PARSE_FAILED'

export class PsdParseError extends Error {
  constructor(
    readonly code: PsdParseErrorCode,
    readonly details: Record<string, unknown>,
    message = code
  ) {
    super(message)
    this.name = 'PsdParseError'
  }
}

export interface PsdBounds {
  left: number
  top: number
  right: number
  bottom: number
}

export interface ParsedPsdLayer {
  id: string
  name: string
  kind: PsdLayerKind
  depth: number
  visible: boolean
  opacity: number
  blendMode: string
  bounds: PsdBounds
  hasMask: boolean
  roleGuesses: string[]
  preview: Buffer
}

export interface ParsedPsd {
  width: number
  height: number
  layerCount: number
  layers: ParsedPsdLayer[]
  compositePreview: Buffer
  metadata: {
    schemaVersion: typeof PSD_IMPORT_SCHEMA_VERSION
    layerCount: number
  }
}

export interface ParsePsdInput {
  bytes: Buffer | Uint8Array
  limits?: Partial<PsdLimits>
}

/**
 * ag-psd 在 Node 下默认通过 canvas 生成解码缓冲区；这里用纯 PixelData 替代，
 * 让 worker 不依赖原生 canvas，同时保持按图层解码的内存边界可控。
 */
initializeCanvas(
  () => {
    throw new Error('canvas is unavailable while parsing PSD files')
  },
  (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }) as ImageData
)

const RGB_COLOR_MODE = 3

const GRAYSCALE_COLOR_MODE = 1

const MIN_PREVIEW_EDGE = 64

const LAYER_PREVIEW_MAX_EDGE = 256

const COMPOSITE_PREVIEW_MAX_EDGE = 512

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const ROLE_KEYWORDS: ReadonlyArray<{ role: string; patterns: readonly string[] }> = [
  { role: 'hair_back', patterns: ['back hair', 'backhair', 'rear hair', 'hair-back', 'hair_back'] },
  {
    role: 'hair_front',
    patterns: ['front hair', 'fronthair', 'bangs', 'fringe', 'hair-front', 'hair_front']
  },
  { role: 'hair', patterns: ['hair'] },
  { role: 'face', patterns: ['face', 'cheek'] },
  { role: 'eyes', patterns: ['eye', 'iris', 'pupil', 'eyelash', 'eyebrow', 'brow'] },
  { role: 'mouth', patterns: ['mouth', 'lip', 'tongue', 'tooth', 'teeth'] },
  { role: 'body', patterns: ['body', 'neck', 'torso'] },
  { role: 'arms', patterns: ['arm', 'hand', 'shoulder'] },
  { role: 'legs', patterns: ['leg', 'foot', 'feet', 'thigh'] },
  {
    role: 'clothes',
    patterns: ['cloth', 'shirt', 'topwear', 'bottomwear', 'skirt', 'dress', 'jacket', 'shoe']
  }
]

const CRC_TABLE = buildCrcTable()

interface RawLayerEntry {
  layer: Layer
  depth: number
}

interface DecodeBudget {
  decodedPixels: number
}

interface PreviewGeometry {
  width: number
  height: number
  scale: number
}

function buildCrcTable(): Uint32Array {
  const table = new Uint32Array(256)
  for (let value = 0; value < 256; value++) {
    let crc = value
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1
    table[value] = crc >>> 0
  }
  return table
}

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff
  for (const byte of bytes) crc = (CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8)) >>> 0
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const typeBytes = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0)
  return Buffer.concat([length, typeBytes, data, crc])
}

function encodePng(width: number, height: number, rgba: Uint8ClampedArray): Buffer {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 6
  const stride = width * 4
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0; y < height; y++) {
    const row = y * (stride + 1)
    raw[row] = 0
    raw.set(rgba.subarray(y * stride, (y + 1) * stride), row + 1)
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function invalid(reason: string): PsdParseError {
  return new PsdParseError('LIVE2D_PSD_INVALID', { reasons: [reason.slice(0, 120)] })
}

function limitExceeded(
  limit: 'bytes' | 'layers' | 'width' | 'height' | 'decodedPixels',
  value: number,
  max: number
): PsdParseError {
  return new PsdParseError('LIVE2D_PSD_LIMIT_EXCEEDED', { limit, value, max })
}

function parseFailure(reason: string): PsdParseError {
  return new PsdParseError('LIVE2D_PSD_PARSE_FAILED', { reason: reason.slice(0, 200) })
}

function previewGeometry(documentWidth: number, documentHeight: number, maxEdge: number): PreviewGeometry {
  const fit = Math.min(1, maxEdge / Math.max(documentWidth, documentHeight))
  const width = Math.max(MIN_PREVIEW_EDGE, Math.round(documentWidth * fit))
  const height = Math.max(MIN_PREVIEW_EDGE, Math.round(documentHeight * fit))
  const scale = Math.min(width / documentWidth, height / documentHeight)
  return { width, height, scale }
}

function drawScaledLayer(
  canvas: Uint8ClampedArray,
  geometry: PreviewGeometry,
  pixels: PixelData,
  bounds: PsdBounds
): void {
  if (pixels.width <= 0 || pixels.height <= 0) return
  const source = pixels.data as Uint8ClampedArray
  const targetWidth = Math.max(1, Math.round((bounds.right - bounds.left) * geometry.scale))
  const targetHeight = Math.max(1, Math.round((bounds.bottom - bounds.top) * geometry.scale))
  const targetLeft = Math.round(bounds.left * geometry.scale)
  const targetTop = Math.round(bounds.top * geometry.scale)
  for (let y = 0; y < targetHeight; y++) {
    const destinationY = targetTop + y
    if (destinationY < 0 || destinationY >= geometry.height) continue
    const sourceY = Math.min(pixels.height - 1, Math.floor(((y + 0.5) * pixels.height) / targetHeight))
    for (let x = 0; x < targetWidth; x++) {
      const destinationX = targetLeft + x
      if (destinationX < 0 || destinationX >= geometry.width) continue
      const sourceX = Math.min(pixels.width - 1, Math.floor(((x + 0.5) * pixels.width) / targetWidth))
      const sourceOffset = (sourceY * pixels.width + sourceX) * 4
      const destinationOffset = (destinationY * geometry.width + destinationX) * 4
      canvas[destinationOffset] = source[sourceOffset] ?? 0
      canvas[destinationOffset + 1] = source[sourceOffset + 1] ?? 0
      canvas[destinationOffset + 2] = source[sourceOffset + 2] ?? 0
      canvas[destinationOffset + 3] = source[sourceOffset + 3] ?? 0
    }
  }
}

function renderPreview(
  pixels: PixelData | undefined,
  bounds: PsdBounds,
  documentWidth: number,
  documentHeight: number,
  maxEdge: number
): Buffer {
  const geometry = previewGeometry(documentWidth, documentHeight, maxEdge)
  const canvas = new Uint8ClampedArray(geometry.width * geometry.height * 4)
  if (pixels) drawScaledLayer(canvas, geometry, pixels, bounds)
  return encodePng(geometry.width, geometry.height, canvas)
}

function flattenLayers(layers: Layer[] | undefined, depth: number, output: RawLayerEntry[]): void {
  for (const layer of layers ?? []) {
    output.push({ layer, depth })
    if (layer.children) flattenLayers(layer.children, depth + 1, output)
  }
}

function layerKind(layer: Layer): PsdLayerKind {
  if (layer.children) return 'group'
  if (layer.text) return 'text'
  if (layer.adjustment) return 'adjustment'
  return 'raster'
}

function layerName(layer: Layer, index: number): string {
  const name = layer.name ?? ''
  if (name.length === 0) return `layer-${index + 1}`
  if (name.length > 255) throw invalid(`layer ${index + 1} name is longer than 255 characters`)
  if (name.includes('/') || name.includes('\\') || name.includes('\0')) {
    throw invalid(`layer ${index + 1} name contains a path separator`)
  }
  return name
}

function layerBounds(layer: Layer, index: number): PsdBounds {
  const bounds = {
    left: layer.left ?? 0,
    top: layer.top ?? 0,
    right: layer.right ?? 0,
    bottom: layer.bottom ?? 0
  }
  const ordered =
    Number.isInteger(bounds.left) &&
    Number.isInteger(bounds.top) &&
    Number.isInteger(bounds.right) &&
    Number.isInteger(bounds.bottom)
  if (!ordered) throw invalid(`layer ${index + 1} has non-integer bounds`)
  if (bounds.right < bounds.left || bounds.bottom < bounds.top) {
    throw invalid(`layer ${index + 1} has unordered bounds`)
  }
  return bounds
}

function maskPixelCount(layer: Layer, index: number): number {
  if (layer.realMask) throw invalid(`layer ${index + 1} uses an unsupported real mask`)
  if (layer.vectorMask && !layer.vectorMask.disable) {
    throw invalid(`layer ${index + 1} uses an unsupported vector mask`)
  }
  if (layer.filterEffectsMasks && layer.filterEffectsMasks.length > 0) {
    throw invalid(`layer ${index + 1} uses an unsupported filter effects mask`)
  }
  const mask = layer.mask
  if (!mask) return 0
  if (mask.disabled) {
    delete layer.mask
    return 0
  }
  const width = (mask.right ?? 0) - (mask.left ?? 0)
  const height = (mask.bottom ?? 0) - (mask.top ?? 0)
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw invalid(`layer ${index + 1} has invalid mask bounds`)
  }
  return width * height
}

function applyLayerMask(layer: Layer, pixels: PixelData): void {
  const mask = layer.mask
  const maskPixels = mask?.imageData
  if (!mask || !maskPixels) return
  const source = pixels.data as Uint8ClampedArray
  const maskSource = maskPixels.data as Uint8ClampedArray
  const layerLeft = layer.left ?? 0
  const layerTop = layer.top ?? 0
  const maskLeft = mask.left ?? 0
  const maskTop = mask.top ?? 0
  const relative = mask.positionRelativeToLayer === true
  const defaultAlpha = mask.defaultColor === 0 ? 0 : 255
  for (let y = 0; y < pixels.height; y++) {
    const maskY = (relative ? y : layerTop + y) - maskTop
    for (let x = 0; x < pixels.width; x++) {
      const maskX = (relative ? x : layerLeft + x) - maskLeft
      const inside = maskX >= 0 && maskY >= 0 && maskX < maskPixels.width && maskY < maskPixels.height
      const maskAlpha = inside
        ? (maskSource[(maskY * maskPixels.width + maskX) * 4] ?? defaultAlpha)
        : defaultAlpha
      const alphaOffset = (y * pixels.width + x) * 4 + 3
      source[alphaOffset] = Math.round(((source[alphaOffset] ?? 0) * maskAlpha) / 255)
    }
  }
}

/** 角色猜测只依据图层名，按关键词优先级返回；同一名字可能命中多个候选角色。 */
export function guessLayerRoles(name: string): string[] {
  const normalized = name.toLowerCase()
  const roles: string[] = []
  for (const entry of ROLE_KEYWORDS) {
    if (entry.patterns.some((pattern) => normalized.includes(pattern))) roles.push(entry.role)
  }
  return roles.slice(0, 8)
}

function normalizeLayer(
  entry: RawLayerEntry,
  index: number,
  documentWidth: number,
  documentHeight: number,
  limits: PsdLimits,
  budget: DecodeBudget
): ParsedPsdLayer {
  const { layer, depth } = entry
  const name = layerName(layer, index)
  const bounds = layerBounds(layer, index)
  const maskPixels = maskPixelCount(layer, index)
  const width = bounds.right - bounds.left
  const height = bounds.bottom - bounds.top
  const pixelCount = width * height + maskPixels
  const projected = budget.decodedPixels + pixelCount
  if (projected > limits.maxDecodedPixels) {
    throw limitExceeded('decodedPixels', projected, limits.maxDecodedPixels)
  }
  let pixels: PixelData | undefined
  if (width > 0 && height > 0) {
    try {
      decodeLayerPixels(layer, true)
    } catch (error) {
      throw parseFailure(`layer ${index + 1} could not be decoded: ${errorMessage(error)}`)
    }
    pixels = layer.imageData
    if (layer.mask && !layer.mask.imageData) {
      throw invalid(`layer ${index + 1} mask could not be decoded`)
    }
    if (pixels && layer.mask) applyLayerMask(layer, pixels)
  }
  budget.decodedPixels = projected
  const preview = renderPreview(pixels, bounds, documentWidth, documentHeight, LAYER_PREVIEW_MAX_EDGE)
  delete layer.rawData
  delete layer.imageData
  if (layer.mask) delete layer.mask.imageData
  return {
    id: `l${index + 1}`,
    name,
    kind: layerKind(layer),
    depth,
    visible: layer.hidden !== true,
    opacity: Math.min(1, Math.max(0, layer.opacity ?? 1)),
    blendMode: (layer.blendMode ?? 'normal').slice(0, 40),
    bounds,
    hasMask: layer.mask !== undefined,
    roleGuesses: guessLayerRoles(name),
    preview
  }
}

function compositePreview(psd: Psd, limits: PsdLimits, budget: DecodeBudget): Buffer {
  const bounds: PsdBounds = { left: 0, top: 0, right: psd.width, bottom: psd.height }
  if (!psd.rawCompositeData) {
    return renderPreview(undefined, bounds, psd.width, psd.height, COMPOSITE_PREVIEW_MAX_EDGE)
  }
  const projected = budget.decodedPixels + psd.width * psd.height
  if (projected > limits.maxDecodedPixels) {
    throw limitExceeded('decodedPixels', projected, limits.maxDecodedPixels)
  }
  let pixels: PixelData | undefined
  try {
    pixels = getCompositeImageData(psd)
  } catch (error) {
    throw parseFailure(`composite image could not be decoded: ${errorMessage(error)}`)
  }
  budget.decodedPixels = projected
  return renderPreview(pixels, bounds, psd.width, psd.height, COMPOSITE_PREVIEW_MAX_EDGE)
}

/**
 * 同步解析 PSD：只读取结构后逐个解码图层，预览先缩放再编码，避免全部图层常驻内存。
 * 失败以 PsdParseError 返回稳定错误码，供 worker 边界原样传递。
 */
export function parsePsdBytes(input: ParsePsdInput): ParsedPsd {
  const limits: PsdLimits = { ...PSD_LIMITS, ...input.limits }
  const bytes = Buffer.isBuffer(input.bytes)
    ? input.bytes
    : Buffer.from(input.bytes.buffer, input.bytes.byteOffset, input.bytes.byteLength)
  if (bytes.length === 0) throw invalid('empty PSD file')
  if (bytes.length > limits.maxBytes) {
    throw limitExceeded('bytes', bytes.length, limits.maxBytes)
  }
  if (bytes.subarray(0, 4).toString('ascii') !== '8BPS') {
    throw invalid('missing 8BPS signature')
  }
  let psd: Psd
  try {
    psd = readPsd(bytes, { useRawData: true, skipThumbnail: true })
  } catch (error) {
    throw parseFailure(`unreadable PSD: ${errorMessage(error)}`)
  }
  if (!Number.isInteger(psd.width) || !Number.isInteger(psd.height) || psd.width <= 0 || psd.height <= 0) {
    throw invalid('invalid document dimensions')
  }
  if (psd.width > limits.maxWidth) throw limitExceeded('width', psd.width, limits.maxWidth)
  if (psd.height > limits.maxHeight) throw limitExceeded('height', psd.height, limits.maxHeight)
  if (psd.bitsPerChannel !== undefined && psd.bitsPerChannel !== 8) {
    throw invalid('only 8-bit PSD files are supported')
  }
  const colorMode = psd.colorMode as unknown as number | undefined
  if (colorMode !== undefined && colorMode !== RGB_COLOR_MODE && colorMode !== GRAYSCALE_COLOR_MODE) {
    throw invalid('unsupported PSD color mode')
  }
  const flattened: RawLayerEntry[] = []
  flattenLayers(psd.children, 0, flattened)
  if (flattened.length === 0) throw invalid('PSD contains no layer records')
  if (flattened.length > limits.maxLayers) {
    throw limitExceeded('layers', flattened.length, limits.maxLayers)
  }
  const budget: DecodeBudget = { decodedPixels: 0 }
  const layers = flattened.map((entry, index) =>
    normalizeLayer(entry, index, psd.width, psd.height, limits, budget)
  )
  const composite = compositePreview(psd, limits, budget)
  return {
    width: psd.width,
    height: psd.height,
    layerCount: layers.length,
    layers,
    compositePreview: composite,
    metadata: { schemaVersion: PSD_IMPORT_SCHEMA_VERSION, layerCount: layers.length }
  }
}
