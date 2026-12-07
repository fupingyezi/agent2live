import { deflateRawSync } from 'node:zlib'
import { buildZipArchive, crc32, type ModelArchiveEntry } from '../../src/domains/live2d/rig/model-archive'
import { LIVE2D_STANDARD_PARAMETERS } from '../../src/domains/live2d/rig/validation'

const ENCODER = new TextEncoder()

const STORE_METHOD = 0

const DEFLATE_METHOD = 8

const LOCAL_HEADER_BYTES = 30

const CENTRAL_HEADER_BYTES = 46

const END_HEADER_BYTES = 22

const LOCAL_FILE_SIGNATURE = 0x04034b50

const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50

const END_OF_CENTRAL_DIRECTORY_SIGNATURE = 0x06054b50

export interface RawZipEntry {
  name: string
  bytes: Uint8Array
  method?: typeof STORE_METHOD | typeof DEFLATE_METHOD
  flags?: number
  externalAttributes?: number
  /** 覆盖声明长度与 CRC，用于构造压缩比或校验不一致的归档。 */
  uncompressedSize?: number
  crc?: number
}

export interface ModelTexture {
  path: string
  bytes: Uint8Array
}

export interface ModelPackageOptions {
  mocVersion?: number
  mocMagic?: string
  groups?: readonly string[]
  textures?: readonly ModelTexture[]
  /** 模型引用与实际条目分离，用来模拟缺失纹理。 */
  textureReferences?: readonly string[]
  extraEntries?: readonly ModelArchiveEntry[]
  includeModelEntry?: boolean
  entryName?: string
}

function writeU16(buffer: Buffer, offset: number, value: number): void {
  buffer.writeUInt16LE(value & 0xffff, offset)
}

function writeU32(buffer: Buffer, offset: number, value: number): void {
  buffer.writeUInt32LE(value >>> 0, offset)
}

/** 直接写 ZIP 结构，让测试能构造正常打包器不会生成的越界、加密与符号链接条目。 */
export function rawZipArchive(entries: readonly RawZipEntry[]): Uint8Array {
  const chunks: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8')
    const raw = Buffer.from(entry.bytes)
    const method = entry.method ?? STORE_METHOD
    const payload = method === DEFLATE_METHOD ? deflateRawSync(raw) : raw
    const uncompressedSize = entry.uncompressedSize ?? raw.byteLength
    const checksum = entry.crc ?? crc32(raw)
    const flags = entry.flags ?? 0

    const local = Buffer.alloc(LOCAL_HEADER_BYTES + name.length)
    writeU32(local, 0, LOCAL_FILE_SIGNATURE)
    writeU16(local, 4, 20)
    writeU16(local, 6, flags)
    writeU16(local, 8, method)
    writeU32(local, 14, checksum)
    writeU32(local, 18, payload.byteLength)
    writeU32(local, 22, uncompressedSize)
    writeU16(local, 26, name.length)
    name.copy(local, LOCAL_HEADER_BYTES)
    chunks.push(local, payload)

    const central = Buffer.alloc(CENTRAL_HEADER_BYTES + name.length)
    writeU32(central, 0, CENTRAL_DIRECTORY_SIGNATURE)
    writeU16(central, 4, 20)
    writeU16(central, 6, 20)
    writeU16(central, 8, flags)
    writeU16(central, 10, method)
    writeU32(central, 16, checksum)
    writeU32(central, 20, payload.byteLength)
    writeU32(central, 24, uncompressedSize)
    writeU16(central, 28, name.length)
    writeU32(central, 38, entry.externalAttributes ?? 0)
    writeU32(central, 42, offset)
    name.copy(central, CENTRAL_HEADER_BYTES)
    centrals.push(central)

    offset += local.length + payload.byteLength
  }

  const centralBytes = centrals.reduce((total, chunk) => total + chunk.length, 0)
  const end = Buffer.alloc(END_HEADER_BYTES)
  writeU32(end, 0, END_OF_CENTRAL_DIRECTORY_SIGNATURE)
  writeU16(end, 8, entries.length)
  writeU16(end, 10, entries.length)
  writeU32(end, 12, centralBytes)
  writeU32(end, 16, offset)
  return Buffer.concat([...chunks, ...centrals, end])
}

export function moc3Bytes(version = 4, magic = 'MOC3'): Uint8Array {
  const bytes = new Uint8Array(96)
  bytes.set(ENCODER.encode(magic.padEnd(4, ' ').slice(0, 4)), 0)
  bytes[4] = version
  return bytes
}

/** 校验只读取 PNG 头；用最小头构造任意尺寸纹理而不用生成真实像素。 */
export function pngHeader(width: number, height: number): Uint8Array {
  const bytes = new Uint8Array(33)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  const buffer = Buffer.from(bytes.buffer)
  buffer.writeUInt32BE(13, 8)
  buffer.write('IHDR', 12, 'ascii')
  buffer.writeUInt32BE(width, 16)
  buffer.writeUInt32BE(height, 20)
  return bytes
}

export function defaultModelTextures(): ModelTexture[] {
  return [{ path: 'textures/texture_00.png', bytes: pngHeader(64, 64) }]
}

function model3Json(options: ModelPackageOptions, textures: readonly ModelTexture[]): Uint8Array {
  const references = options.textureReferences ?? textures.map((texture) => texture.path)
  return ENCODER.encode(
    JSON.stringify({
      Version: 3,
      FileReferences: {
        Moc: 'Haru.moc3',
        Textures: [...references],
        Physics: 'Haru.physics3.json',
        Motions: { Idle: [{ File: 'motions/idle.motion3.json' }] },
        Expressions: [{ Name: 'smile', File: 'expressions/smile.exp3.json' }]
      },
      Groups: [{ Name: 'Param', Ids: [...(options.groups ?? LIVE2D_STANDARD_PARAMETERS)] }]
    })
  )
}

export function modelPackageEntries(options: ModelPackageOptions = {}): ModelArchiveEntry[] {
  const textures = options.textures ?? defaultModelTextures()
  const entries: ModelArchiveEntry[] = [
    { relativePath: 'Haru.moc3', bytes: moc3Bytes(options.mocVersion ?? 4, options.mocMagic ?? 'MOC3') },
    ...textures.map((texture) => ({ relativePath: texture.path, bytes: texture.bytes })),
    { relativePath: 'Haru.physics3.json', bytes: ENCODER.encode('{"Physics":{}}') },
    { relativePath: 'motions/idle.motion3.json', bytes: ENCODER.encode('{"Version":3}') },
    { relativePath: 'expressions/smile.exp3.json', bytes: ENCODER.encode('{"Type":"Live2D Expression"}') }
  ]
  if (options.includeModelEntry !== false) {
    entries.push({
      relativePath: options.entryName ?? 'Haru.model3.json',
      bytes: model3Json(options, textures)
    })
  }
  entries.push(...(options.extraEntries ?? []))
  return entries
}

export function modelPackageBytes(options: ModelPackageOptions = {}): Uint8Array {
  return buildZipArchive(modelPackageEntries(options))
}
