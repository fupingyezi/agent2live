import { inflateRawSync } from 'node:zlib'

/** 模型包只允许运行时可加载的文件类型；其余扩展名在解压前拒绝。 */
export const MODEL_ARCHIVE_EXTENSIONS: ReadonlySet<string> = new Set([
  '.json',
  '.moc3',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.wav',
  '.mp3',
  '.ogg'
])

export interface ModelArchiveLimits {
  maxEntries: number
  maxEntryBytes: number
  maxTotalBytes: number
  /** 声明压缩比超过该倍数的条目视为压缩炸弹。 */
  maxCompressionRatio: number
  allowedExtensions: ReadonlySet<string> | null
}

export const DEFAULT_MODEL_ARCHIVE_LIMITS: ModelArchiveLimits = {
  maxEntries: 512,
  maxEntryBytes: 32 * 1024 * 1024,
  maxTotalBytes: 256 * 1024 * 1024,
  maxCompressionRatio: 200,
  allowedExtensions: MODEL_ARCHIVE_EXTENSIONS
}

export type ModelArchiveErrorCode =
  | 'PATH_UNSAFE'
  | 'DUPLICATE_ENTRY'
  | 'UNSUPPORTED_EXTENSION'
  | 'TOO_MANY_ENTRIES'
  | 'ENTRY_TOO_LARGE'
  | 'TOTAL_TOO_LARGE'
  | 'COMPRESSION_RATIO'
  | 'CORRUPT_ZIP'
  | 'ENCRYPTED_ENTRY'
  | 'SYMLINK_ENTRY'
  | 'UNSUPPORTED_METHOD'

/** 解压失败必须能区分路径越界与容量限制，调用方据此选择错误码。 */
export class ModelArchiveError extends Error {
  constructor(
    readonly code: ModelArchiveErrorCode,
    readonly entry: string | null,
    message: string
  ) {
    super(message)
    this.name = 'ModelArchiveError'
  }
}

export interface ModelArchiveEntry {
  relativePath: string
  bytes: Uint8Array
}

export interface ModelArchiveFile extends ModelArchiveEntry {
  isDirectory: boolean
}

const LOCAL_FILE_SIGNATURE = 0x04034b50

const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50

const END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50

const LOCAL_HEADER_BYTES = 30

const CENTRAL_HEADER_BYTES = 46

const END_HEADER_BYTES = 22

const MAX_NAME_BYTES = 500

const UTF8_NAME_FLAG = 0x0800

const ENCRYPTED_FLAG = 0x0001

const DATA_DESCRIPTOR_FLAG = 0x0008

const STORE_METHOD = 0

const DEFLATE_METHOD = 8

const SYMLINK_MODE = 0xa000

// 固定 DOS 时间戳让同一文件族每次生成相同的归档字节，归档 hash 只由内容决定。
const FIXED_DOS_DATE = (0 << 9) | (1 << 5) | 1

const FIXED_DOS_TIME = 0

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) === 1 ? (value >>> 1) ^ 0xedb88320 : value >>> 1
    }
    table[index] = value >>> 0
  }
  return table
})()

export function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8)) >>> 0
  }
  return (crc ^ 0xffffffff) >>> 0
}

function u16(buffer: Buffer, offset: number): number {
  return buffer.readUInt16LE(offset)
}

function u32(buffer: Buffer, offset: number): number {
  return buffer.readUInt32LE(offset)
}

function writeU16(buffer: Buffer, offset: number, value: number): void {
  buffer.writeUInt16LE(value & 0xffff, offset)
}

function writeU32(buffer: Buffer, offset: number, value: number): void {
  buffer.writeUInt32LE(value >>> 0, offset)
}

export function normalizeModelPath(name: string): string {
  if (name.includes('\0') || name.includes('\\')) {
    throw new ModelArchiveError('PATH_UNSAFE', name, `archive path is not portable: ${name}`)
  }
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
    throw new ModelArchiveError('PATH_UNSAFE', name, `archive path is absolute: ${name}`)
  }
  const segments = name.split('/')
  if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) {
    throw new ModelArchiveError('PATH_UNSAFE', name, `archive path is not contained: ${name}`)
  }
  return segments.join('/')
}

function extensionOf(name: string): string {
  const index = name.lastIndexOf('.')
  return index < 0 ? '' : name.slice(index).toLowerCase()
}

function assertSmallEnough(
  name: string,
  uncompressedBytes: number,
  compressedBytes: number,
  method: number,
  limits: ModelArchiveLimits
): void {
  if (uncompressedBytes > limits.maxEntryBytes) {
    throw new ModelArchiveError('ENTRY_TOO_LARGE', name, `archive entry is too large: ${name}`)
  }
  if (uncompressedBytes > 1024 * 1024 && compressedBytes > 0) {
    const ratio = uncompressedBytes / compressedBytes
    if (ratio > limits.maxCompressionRatio) {
      throw new ModelArchiveError('COMPRESSION_RATIO', name, `archive entry ratio is unsafe: ${name}`)
    }
  }
  if (method === DEFLATE_METHOD && compressedBytes === 0 && uncompressedBytes > 0) {
    throw new ModelArchiveError('CORRUPT_ZIP', name, `archive entry has no compressed data: ${name}`)
  }
}

/**
 * 生成以 store 方式写入的确定性 ZIP：条目按路径排序、时间戳固定、不写额外字段。
 * 归档本身不是信任边界，读取方仍按同一套路径与容量规则复核。
 */
export function buildZipArchive(entries: readonly ModelArchiveEntry[]): Uint8Array {
  const sorted = [...entries].sort((left, right) =>
    left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0
  )
  const seen = new Set<string>()
  const names = sorted.map((entry) => {
    if (entry.relativePath.length === 0 || Buffer.byteLength(entry.relativePath) > MAX_NAME_BYTES) {
      throw new ModelArchiveError('PATH_UNSAFE', entry.relativePath, 'archive path length is invalid')
    }
    if (seen.has(entry.relativePath)) {
      throw new ModelArchiveError(
        'DUPLICATE_ENTRY',
        entry.relativePath,
        `duplicate archive path: ${entry.relativePath}`
      )
    }
    seen.add(entry.relativePath)
    return entry.relativePath
  })

  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const [index, entry] of sorted.entries()) {
    const name = Buffer.from(names[index]!, 'utf8')
    const data = Buffer.from(entry.bytes)
    const checksum = crc32(data)
    const local = Buffer.alloc(LOCAL_HEADER_BYTES + name.length)
    writeU32(local, 0, LOCAL_FILE_SIGNATURE)
    writeU16(local, 4, 20)
    writeU16(local, 6, UTF8_NAME_FLAG)
    writeU16(local, 8, STORE_METHOD)
    writeU16(local, 10, FIXED_DOS_TIME)
    writeU16(local, 12, FIXED_DOS_DATE)
    writeU32(local, 14, checksum)
    writeU32(local, 18, data.length)
    writeU32(local, 22, data.length)
    writeU16(local, 26, name.length)
    writeU16(local, 28, 0)
    name.copy(local, LOCAL_HEADER_BYTES)
    locals.push(local, data)

    const central = Buffer.alloc(CENTRAL_HEADER_BYTES + name.length)
    writeU32(central, 0, CENTRAL_DIRECTORY_SIGNATURE)
    writeU16(central, 4, 20)
    writeU16(central, 6, 20)
    writeU16(central, 8, UTF8_NAME_FLAG)
    writeU16(central, 10, STORE_METHOD)
    writeU16(central, 12, FIXED_DOS_TIME)
    writeU16(central, 14, FIXED_DOS_DATE)
    writeU32(central, 16, checksum)
    writeU32(central, 20, data.length)
    writeU32(central, 24, data.length)
    writeU16(central, 28, name.length)
    writeU16(central, 30, 0)
    writeU16(central, 32, 0)
    writeU16(central, 34, 0)
    writeU16(central, 36, 0)
    writeU32(central, 38, 0)
    writeU32(central, 42, offset)
    name.copy(central, CENTRAL_HEADER_BYTES)
    centrals.push(central)

    offset += local.length + data.length
  }

  const centralBytes = centrals.reduce((total, chunk) => total + chunk.length, 0)
  const end = Buffer.alloc(END_HEADER_BYTES)
  writeU32(end, 0, END_OF_CENTRAL_DIRECTORY_SIGNATURE)
  writeU16(end, 4, 0)
  writeU16(end, 6, 0)
  writeU16(end, 8, sorted.length)
  writeU16(end, 10, sorted.length)
  writeU32(end, 12, centralBytes)
  writeU32(end, 16, offset)
  writeU16(end, 20, 0)
  return Buffer.concat([...locals, ...centrals, end])
}

function findEndOfCentralDirectory(buffer: Buffer): number {
  const minimum = Math.max(0, buffer.length - END_HEADER_BYTES - 0xffff)
  for (let offset = buffer.length - END_HEADER_BYTES; offset >= minimum; offset -= 1) {
    if (u32(buffer, offset) !== END_OF_CENTRAL_DIRECTORY_SIGNATURE) continue
    const commentLength = u16(buffer, offset + 20)
    if (offset + END_HEADER_BYTES + commentLength === buffer.length) return offset
  }
  throw new ModelArchiveError('CORRUPT_ZIP', null, 'archive end record is missing')
}

function readStoredBytes(
  buffer: Buffer,
  dataOffset: number,
  compressedBytes: number,
  uncompressedBytes: number,
  method: number,
  name: string
): Uint8Array {
  if (dataOffset + compressedBytes > buffer.length) {
    throw new ModelArchiveError('CORRUPT_ZIP', name, `archive entry is truncated: ${name}`)
  }
  if (method === STORE_METHOD) {
    if (compressedBytes !== uncompressedBytes) {
      throw new ModelArchiveError('CORRUPT_ZIP', name, `archive entry size is inconsistent: ${name}`)
    }
    return new Uint8Array(buffer.subarray(dataOffset, dataOffset + compressedBytes))
  }
  if (method === DEFLATE_METHOD) {
    let inflated: Buffer
    try {
      inflated = inflateRawSync(buffer.subarray(dataOffset, dataOffset + compressedBytes), {
        maxOutputLength: Math.max(1, uncompressedBytes)
      })
    } catch {
      throw new ModelArchiveError('CORRUPT_ZIP', name, `archive entry cannot be inflated: ${name}`)
    }
    if (inflated.length !== uncompressedBytes) {
      throw new ModelArchiveError('CORRUPT_ZIP', name, `archive entry size is inconsistent: ${name}`)
    }
    return new Uint8Array(inflated)
  }
  throw new ModelArchiveError('UNSUPPORTED_METHOD', name, `archive entry method is unsupported: ${name}`)
}

/**
 * 读取 ZIP 并只返回普通文件；路径、重复项、扩展名、容量与 CRC 都在写入磁盘前校验，
 * 目录条目直接跳过。压缩方法只接受 store/deflate，加密与符号链接一律拒绝。
 */
export function readZipArchive(
  bytes: Uint8Array,
  limits: ModelArchiveLimits = DEFAULT_MODEL_ARCHIVE_LIMITS
): ModelArchiveFile[] {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (buffer.length < END_HEADER_BYTES) {
    throw new ModelArchiveError('CORRUPT_ZIP', null, 'archive is too short')
  }
  const end = findEndOfCentralDirectory(buffer)
  const disk = u16(buffer, end + 4)
  const centralDisk = u16(buffer, end + 6)
  const entryCount = u16(buffer, end + 10)
  const centralBytes = u32(buffer, end + 12)
  const centralOffset = u32(buffer, end + 16)
  if (disk !== 0 || centralDisk !== 0) {
    throw new ModelArchiveError('CORRUPT_ZIP', null, 'multi-disk archives are unsupported')
  }
  if (entryCount > limits.maxEntries) {
    throw new ModelArchiveError('TOO_MANY_ENTRIES', null, 'archive has too many entries')
  }
  if (centralOffset + centralBytes > buffer.length) {
    throw new ModelArchiveError('CORRUPT_ZIP', null, 'archive central directory is truncated')
  }

  const files: ModelArchiveFile[] = []
  const seen = new Set<string>()
  let totalBytes = 0
  let cursor = centralOffset
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + CENTRAL_HEADER_BYTES > buffer.length) {
      throw new ModelArchiveError('CORRUPT_ZIP', null, 'archive central directory is truncated')
    }
    if (u32(buffer, cursor) !== CENTRAL_DIRECTORY_SIGNATURE) {
      throw new ModelArchiveError('CORRUPT_ZIP', null, 'archive central directory is malformed')
    }
    const flags = u16(buffer, cursor + 8)
    const method = u16(buffer, cursor + 10)
    const checksum = u32(buffer, cursor + 16)
    const compressedBytes = u32(buffer, cursor + 20)
    const uncompressedBytes = u32(buffer, cursor + 24)
    const nameLength = u16(buffer, cursor + 28)
    const extraLength = u16(buffer, cursor + 30)
    const commentLength = u16(buffer, cursor + 32)
    const externalAttributes = u32(buffer, cursor + 38)
    const localOffset = u32(buffer, cursor + 42)
    const nameStart = cursor + CENTRAL_HEADER_BYTES
    if (nameStart + nameLength > buffer.length) {
      throw new ModelArchiveError('CORRUPT_ZIP', null, 'archive entry name is truncated')
    }
    const rawName = buffer.subarray(nameStart, nameStart + nameLength).toString('utf8')
    cursor = nameStart + nameLength + extraLength + commentLength

    if ((flags & ENCRYPTED_FLAG) !== 0) {
      throw new ModelArchiveError('ENCRYPTED_ENTRY', rawName, `archive entry is encrypted: ${rawName}`)
    }
    if ((flags & DATA_DESCRIPTOR_FLAG) !== 0) {
      throw new ModelArchiveError('CORRUPT_ZIP', rawName, `archive entry uses a data descriptor: ${rawName}`)
    }
    if (((externalAttributes >>> 16) & 0xf000) === SYMLINK_MODE) {
      throw new ModelArchiveError('SYMLINK_ENTRY', rawName, `archive entry is a symlink: ${rawName}`)
    }
    if (rawName.endsWith('/')) {
      normalizeModelPath(rawName.slice(0, -1))
      continue
    }

    const name = normalizeModelPath(rawName)
    if (seen.has(name)) {
      throw new ModelArchiveError('DUPLICATE_ENTRY', name, `duplicate archive path: ${name}`)
    }
    seen.add(name)
    const extension = extensionOf(name)
    if (limits.allowedExtensions !== null && !limits.allowedExtensions.has(extension)) {
      throw new ModelArchiveError('UNSUPPORTED_EXTENSION', name, `archive entry type is unsupported: ${name}`)
    }
    if (totalBytes + uncompressedBytes > limits.maxTotalBytes) {
      throw new ModelArchiveError('TOTAL_TOO_LARGE', name, 'archive expands beyond the total limit')
    }
    assertSmallEnough(name, uncompressedBytes, compressedBytes, method, limits)
    totalBytes += uncompressedBytes

    if (localOffset + LOCAL_HEADER_BYTES > buffer.length) {
      throw new ModelArchiveError('CORRUPT_ZIP', name, `archive entry header is truncated: ${name}`)
    }
    if (u32(buffer, localOffset) !== LOCAL_FILE_SIGNATURE) {
      throw new ModelArchiveError('CORRUPT_ZIP', name, `archive entry header is malformed: ${name}`)
    }
    const localNameLength = u16(buffer, localOffset + 26)
    const localExtraLength = u16(buffer, localOffset + 28)
    const localNameStart = localOffset + LOCAL_HEADER_BYTES
    if (localNameStart + localNameLength > buffer.length) {
      throw new ModelArchiveError('CORRUPT_ZIP', name, `archive entry name is truncated: ${name}`)
    }
    const localName = buffer.subarray(localNameStart, localNameStart + localNameLength).toString('utf8')
    if (localName !== rawName) {
      throw new ModelArchiveError('CORRUPT_ZIP', name, `archive entry name mismatch: ${name}`)
    }
    const dataOffset = localNameStart + localNameLength + localExtraLength
    const content = readStoredBytes(buffer, dataOffset, compressedBytes, uncompressedBytes, method, name)
    if (crc32(content) !== checksum) {
      throw new ModelArchiveError('CORRUPT_ZIP', name, `archive entry checksum mismatch: ${name}`)
    }
    files.push({ relativePath: name, bytes: content, isDirectory: false })
  }
  return files
}
