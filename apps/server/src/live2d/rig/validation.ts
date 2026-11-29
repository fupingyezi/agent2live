import { AppError } from '../../errors'
import { ModelArchiveError, normalizeModelPath } from './model-archive'

/** Cubism 4.2 是当前导出基线；产物记录该版本字符串而不是运行时的真实 Core 版本。 */
export const MODEL_CUBISM_CORE_VERSION = 'cubism-4.2'

export const MODEL_RUNTIME_VERSION = 'live2d-runtime/1'

export const MODEL_MAX_FILES = 512

export const MODEL_MAX_FILE_BYTES = 32 * 1024 * 1024

export const MODEL_MAX_TOTAL_BYTES = 256 * 1024 * 1024

export const MODEL_MAX_TEXTURE_EDGE = 8192

export const SUPPORTED_MOC_VERSIONS: readonly number[] = [3, 4, 5]

/** 没有绑定参数时按 Cubism 模型的最低控制集合检查，确保运行时能驱动基本动作。 */
export const LIVE2D_STANDARD_PARAMETERS = [
  'ParamAngleX',
  'ParamAngleY',
  'ParamAngleZ',
  'ParamEyeLOpen',
  'ParamEyeROpen',
  'ParamMouthOpenY',
  'ParamBreath'
] as const

export interface ModelBundleFile {
  relativePath: string
  bytes: Uint8Array
}

export interface ModelCapabilities {
  motions: string[]
  expressions: number
  physics: boolean
  pose: boolean
}

export interface ModelValidation {
  entry: string | null
  mocVersion: number
  capabilities: ModelCapabilities
  requiredParameters: string[]
  blockers: string[]
  warnings: string[]
}

interface TextureInfo {
  format: 'png' | 'jpeg' | 'webp'
  width: number
  height: number
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]

const JPEG_SOF_MARKERS: ReadonlySet<number> = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf
])

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function byteAt(bytes: Uint8Array, index: number): number {
  return bytes[index] ?? 0
}

function readU16BE(bytes: Uint8Array, offset: number): number {
  return (byteAt(bytes, offset) << 8) | byteAt(bytes, offset + 1)
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((byteAt(bytes, offset) << 24) |
      (byteAt(bytes, offset + 1) << 16) |
      (byteAt(bytes, offset + 2) << 8) |
      byteAt(bytes, offset + 3)) >>>
    0
  )
}

function readU16LE(bytes: Uint8Array, offset: number): number {
  return byteAt(bytes, offset) | (byteAt(bytes, offset + 1) << 8)
}

function readU24LE(bytes: Uint8Array, offset: number): number {
  return byteAt(bytes, offset) | (byteAt(bytes, offset + 1) << 8) | (byteAt(bytes, offset + 2) << 16)
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
  let value = ''
  for (let index = 0; index < length; index += 1) value += String.fromCharCode(byteAt(bytes, offset + index))
  return value
}

function pngInfo(bytes: Uint8Array): TextureInfo | null {
  if (bytes.length < 24) return null
  for (const [index, expected] of PNG_SIGNATURE.entries()) {
    if (byteAt(bytes, index) !== expected) return null
  }
  if (ascii(bytes, 12, 4) !== 'IHDR') return null
  return { format: 'png', width: readU32BE(bytes, 16), height: readU32BE(bytes, 20) }
}

function jpegInfo(bytes: Uint8Array): TextureInfo | null {
  if (bytes.length < 4 || byteAt(bytes, 0) !== 0xff || byteAt(bytes, 1) !== 0xd8) return null
  let offset = 2
  while (offset + 4 <= bytes.length) {
    if (byteAt(bytes, offset) !== 0xff) {
      offset += 1
      continue
    }
    const marker = byteAt(bytes, offset + 1)
    if (marker === 0xff) {
      offset += 1
      continue
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2
      continue
    }
    const size = readU16BE(bytes, offset + 2)
    if (size < 2) return null
    if (JPEG_SOF_MARKERS.has(marker)) {
      if (offset + 9 > bytes.length) return null
      return {
        format: 'jpeg',
        height: readU16BE(bytes, offset + 5),
        width: readU16BE(bytes, offset + 7)
      }
    }
    offset += 2 + size
  }
  return null
}

function webpInfo(bytes: Uint8Array): TextureInfo | null {
  if (bytes.length < 30) return null
  if (ascii(bytes, 0, 4) !== 'RIFF' || ascii(bytes, 8, 4) !== 'WEBP') return null
  const chunk = ascii(bytes, 12, 4)
  if (chunk === 'VP8X') {
    return { format: 'webp', width: 1 + readU24LE(bytes, 24), height: 1 + readU24LE(bytes, 27) }
  }
  if (chunk === 'VP8 ') {
    if (byteAt(bytes, 23) !== 0x9d || byteAt(bytes, 24) !== 0x01 || byteAt(bytes, 25) !== 0x2a) {
      return null
    }
    return {
      format: 'webp',
      width: readU16LE(bytes, 26) & 0x3fff,
      height: readU16LE(bytes, 28) & 0x3fff
    }
  }
  if (chunk === 'VP8L') {
    if (byteAt(bytes, 20) !== 0x2f) return null
    const bits =
      byteAt(bytes, 21) | (byteAt(bytes, 22) << 8) | (byteAt(bytes, 23) << 16) | (byteAt(bytes, 24) << 24)
    return {
      format: 'webp',
      width: 1 + (bits & 0x3fff),
      height: 1 + ((bits >>> 14) & 0x3fff)
    }
  }
  return null
}

function textureInfo(bytes: Uint8Array): TextureInfo | null {
  return pngInfo(bytes) ?? jpegInfo(bytes) ?? webpInfo(bytes)
}

function parseJsonObject(bytes: Uint8Array): Record<string, unknown> | null {
  let value: unknown
  try {
    value = JSON.parse(Buffer.from(bytes).toString('utf8'))
  } catch {
    return null
  }
  return isPlainObject(value) ? value : null
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is string => typeof item === 'string')
}

function referenceList(model: Record<string, unknown>): string[] {
  const references = model['FileReferences']
  if (!isPlainObject(references)) return []
  const found: string[] = []
  const moc = references['Moc']
  if (typeof moc === 'string') found.push(moc)
  found.push(...stringArray(references['Textures']))
  const physics = references['Physics']
  if (typeof physics === 'string') found.push(physics)
  const pose = references['Pose']
  if (typeof pose === 'string') found.push(pose)
  const motions = references['Motions']
  if (isPlainObject(motions)) {
    for (const group of Object.values(motions)) {
      if (!Array.isArray(group)) continue
      for (const item of group) {
        if (isPlainObject(item) && typeof item['File'] === 'string') found.push(item['File'])
      }
    }
  }
  const expressions = references['Expressions']
  if (Array.isArray(expressions)) {
    for (const item of expressions) {
      if (isPlainObject(item) && typeof item['File'] === 'string') found.push(item['File'])
    }
  }
  return found
}

function declaredParameters(model: Record<string, unknown>): string[] {
  const groups = model['Groups']
  if (!Array.isArray(groups)) return []
  const ids = new Set<string>()
  for (const group of groups) {
    if (!isPlainObject(group)) continue
    for (const id of stringArray(group['Ids'])) ids.add(id)
  }
  return [...ids]
}

function requiredParameters(rigState: Record<string, unknown>): string[] {
  const parameters = rigState['parameters']
  if (Array.isArray(parameters)) {
    const ids = parameters.flatMap((parameter) =>
      isPlainObject(parameter) && typeof parameter['id'] === 'string' ? [parameter['id']] : []
    )
    if (ids.length > 0) return [...new Set(ids)]
  }
  return [...LIVE2D_STANDARD_PARAMETERS]
}

function writeTextureBlocker(info: TextureInfo | null, path: string, blockers: string[]): void {
  if (info === null) {
    blockers.push(`texture format is unsupported: ${path}`)
    return
  }
  if (info.width <= 0 || info.height <= 0) {
    blockers.push(`texture size is invalid: ${path}`)
    return
  }
  if (info.width > MODEL_MAX_TEXTURE_EDGE || info.height > MODEL_MAX_TEXTURE_EDGE) {
    blockers.push(`texture is too large: ${path}`)
  }
}

/**
 * 模型文件族校验只做静态证明：唯一入口、moc3 头、引用闭包、路径包含与资源上限。
 * 需要 Cubism Core 才能确认的参数集合改由模型设置声明的参数组核对。
 */
export function validateModelBundle(
  files: readonly ModelBundleFile[],
  rigState: Record<string, unknown>
): ModelValidation {
  const blockers: string[] = []
  const warnings: string[] = []
  const byPath = new Map<string, Uint8Array>()
  let totalBytes = 0

  if (files.length > MODEL_MAX_FILES) blockers.push('bundle has too many files')
  for (const file of files) {
    let path: string
    try {
      path = normalizeModelPath(file.relativePath)
    } catch (error) {
      const detail = error instanceof ModelArchiveError ? error.message : 'bundle path is invalid'
      blockers.push(detail)
      continue
    }
    if (byPath.has(path)) {
      blockers.push(`duplicate bundle path: ${path}`)
      continue
    }
    if (file.bytes.byteLength > MODEL_MAX_FILE_BYTES) {
      blockers.push(`file is too large: ${path}`)
    }
    totalBytes += file.bytes.byteLength
    byPath.set(path, file.bytes)
  }
  if (totalBytes > MODEL_MAX_TOTAL_BYTES) blockers.push('bundle exceeds the total size limit')

  const entries = [...byPath.keys()].filter((path) => path.toLowerCase().endsWith('.model3.json'))
  let entry: string | null = entries[0] ?? null
  let mocVersion = 0
  const capabilities: ModelCapabilities = {
    motions: [],
    expressions: 0,
    physics: false,
    pose: false
  }
  let required: string[] = []

  if (entries.length === 0) {
    blockers.push('model entry is missing')
  } else if (entries.length > 1) {
    blockers.push(`multiple model entries: ${entries.join(', ')}`)
  } else if (entry !== null) {
    const model = parseJsonObject(byPath.get(entry)!)
    if (model === null) {
      blockers.push(`model entry is not valid JSON: ${entry}`)
    } else {
      const references = model['FileReferences']
      if (!isPlainObject(references)) {
        blockers.push(`model entry has no file references: ${entry}`)
      } else {
        const moc = references['Moc']
        if (typeof moc !== 'string') {
          blockers.push(`model entry has no moc3 reference: ${entry}`)
        }
        const textures = stringArray(references['Textures'])
        if (textures.length === 0) blockers.push(`model entry has no textures: ${entry}`)
        capabilities.motions = isPlainObject(references['Motions']) ? Object.keys(references['Motions']) : []
        capabilities.expressions = Array.isArray(references['Expressions'])
          ? references['Expressions'].length
          : 0
        capabilities.physics = typeof references['Physics'] === 'string'
        capabilities.pose = typeof references['Pose'] === 'string'
      }

      const referenced = new Set<string>()
      for (const reference of referenceList(model)) {
        let path: string
        try {
          path = normalizeModelPath(reference)
        } catch {
          blockers.push(`reference path escapes the bundle: ${reference}`)
          continue
        }
        if (referenced.has(path)) continue
        referenced.add(path)
        const bytes = byPath.get(path)
        if (bytes === undefined) {
          blockers.push(`missing reference: ${path}`)
        }
      }

      const texturePaths = isPlainObject(model['FileReferences'])
        ? stringArray(model['FileReferences']['Textures'])
        : []
      for (const texture of texturePaths) {
        let path: string
        try {
          path = normalizeModelPath(texture)
        } catch {
          continue
        }
        const bytes = byPath.get(path)
        if (bytes === undefined) continue
        writeTextureBlocker(textureInfo(bytes), path, blockers)
      }

      for (const reference of referenceList(model).filter((item) => item.toLowerCase().endsWith('.json'))) {
        let path: string
        try {
          path = normalizeModelPath(reference)
        } catch {
          continue
        }
        const bytes = byPath.get(path)
        if (bytes !== undefined && parseJsonObject(bytes) === null) {
          blockers.push(`reference is not valid JSON: ${path}`)
        }
      }

      required = requiredParameters(rigState)
      const available = new Set(declaredParameters(model))
      for (const parameter of required) {
        if (!available.has(parameter)) blockers.push(`missing required parameter: ${parameter}`)
      }
    }
  }

  const mocPaths = [...byPath.keys()].filter((path) => path.toLowerCase().endsWith('.moc3'))
  if (mocPaths.length === 0) {
    blockers.push('bundle has no moc3 file')
  } else if (mocPaths.length > 1) {
    blockers.push(`multiple moc3 files: ${mocPaths.join(', ')}`)
  } else {
    const mocBytes = byPath.get(mocPaths[0]!)!
    if (mocBytes.length < 8 || ascii(mocBytes, 0, 4) !== 'MOC3') {
      blockers.push('moc3 magic is invalid')
    } else {
      mocVersion = byteAt(mocBytes, 4)
      if (!SUPPORTED_MOC_VERSIONS.includes(mocVersion)) {
        blockers.push(`unsupported moc version: ${mocVersion}`)
      }
    }
  }

  return {
    entry,
    mocVersion,
    capabilities,
    requiredParameters: required,
    blockers,
    warnings
  }
}

function firstReferenceBlocker(blockers: readonly string[]): string | null {
  for (const blocker of blockers) {
    const prefix =
      blocker.startsWith('missing reference:') || blocker.startsWith('reference is not valid JSON:')
    const texture = blocker.startsWith('texture format') || blocker.startsWith('texture size')
    const escape = blocker.startsWith('reference path escapes') || blocker.startsWith('archive path')
    if (prefix || texture || escape) {
      const separator = blocker.lastIndexOf(': ')
      return separator < 0 ? blocker : blocker.slice(separator + 2)
    }
  }
  return null
}

/** 把静态校验结论收敛为稳定错误码：入口、版本、引用与其余质检阻塞分别可定位。 */
export function modelBundleError(validation: ModelValidation): AppError | null {
  if (validation.blockers.length === 0) return null
  const blockers = validation.blockers.slice(0, 50)
  if (
    blockers.some(
      (blocker) => blocker === 'model entry is missing' || blocker.startsWith('multiple model entries')
    )
  ) {
    return new AppError('MODEL_ENTRY_NOT_FOUND', {
      ...(validation.entry === null ? {} : { entry: validation.entry })
    })
  }
  if (blockers.some((blocker) => blocker.startsWith('unsupported moc version'))) {
    return new AppError('MODEL_RUNTIME_INCOMPATIBLE', { mocVersion: validation.mocVersion })
  }
  const reference = firstReferenceBlocker(blockers)
  if (reference !== null) {
    return new AppError('MODEL_REFERENCE_INVALID', { reference })
  }
  return new AppError('MODEL_QC_FAILED', { blockers })
}
