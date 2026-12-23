import { deflateSync, inflateSync } from 'node:zlib'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const COLOR_CHANNELS: Readonly<Record<number, number>> = { 0: 1, 2: 3, 4: 2, 6: 4 }

export interface DecodedRgba {
  width: number
  height: number
  data: Buffer
}

interface PngChunks {
  width: number
  height: number
  colorType: number
  idat: Buffer[]
}

interface PngHeaderFields {
  width: number
  height: number
  bitDepth: number
  colorType: number
  interlace: number
}

function parseIhdr(chunk: Buffer): PngHeaderFields | null {
  if (chunk.length !== 13) return null
  const bitDepth = chunk[8] ?? 0
  const colorType = chunk[9] ?? -1
  if (chunk[10] !== 0 || chunk[11] !== 0) return null
  return {
    width: chunk.readUInt32BE(0),
    height: chunk.readUInt32BE(4),
    bitDepth,
    colorType,
    interlace: chunk[12] ?? 0
  }
}

interface ChunkScan {
  header: PngHeaderFields | null
  idat: Buffer[]
  ended: boolean
}

function scanChunk(type: string, chunk: Buffer, scan: ChunkScan): boolean {
  if (type === 'IHDR') {
    const header = parseIhdr(chunk)
    if (header === null) return false
    scan.header = header
  } else if (type === 'IDAT') {
    scan.idat.push(chunk)
  } else if (type === 'IEND') {
    scan.ended = true
  }
  return true
}

function readPngChunks(bytes: Buffer): PngChunks | null {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return null
  let offset = 8
  const scan: ChunkScan = { header: null, idat: [], ended: false }
  while (offset + 8 <= bytes.length && !scan.ended) {
    const length = bytes.readUInt32BE(offset)
    const type = bytes.toString('ascii', offset + 4, offset + 8)
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    if (dataEnd + 4 > bytes.length) return null
    if (!scanChunk(type, bytes.subarray(dataStart, dataEnd), scan)) return null
    offset = dataEnd + 4
  }
  const header = scan.header
  if (
    !scan.ended ||
    header === null ||
    header.width <= 0 ||
    header.height <= 0 ||
    header.bitDepth !== 8 ||
    header.interlace !== 0
  ) {
    return null
  }
  return { width: header.width, height: header.height, colorType: header.colorType, idat: scan.idat }
}

function paeth(left: number, up: number, upLeft: number): number {
  const estimate = left + up - upLeft
  const leftDistance = Math.abs(estimate - left)
  const upDistance = Math.abs(estimate - up)
  const upLeftDistance = Math.abs(estimate - upLeft)
  if (leftDistance <= upDistance && leftDistance <= upLeftDistance) return left
  return upDistance <= upLeftDistance ? up : upLeft
}

function filterValue(filter: number, raw: number, left: number, up: number, upLeft: number): number {
  if (filter === 1) return (raw + left) & 0xff
  if (filter === 2) return (raw + up) & 0xff
  if (filter === 3) return (raw + Math.floor((left + up) / 2)) & 0xff
  if (filter === 4) return (raw + paeth(left, up, upLeft)) & 0xff
  return raw
}

function unfilterRow(row: Buffer, previous: Buffer, output: Buffer, filter: number, channels: number): void {
  for (let index = 0; index < output.length; index += 1) {
    const left = index >= channels ? (output[index - channels] ?? 0) : 0
    const up = previous[index] ?? 0
    const upLeft = index >= channels ? (previous[index - channels] ?? 0) : 0
    output[index] = filterValue(filter, row[index] ?? 0, left, up, upLeft)
  }
}

function unfilterPixels(inflated: Buffer, width: number, height: number, channels: number): Buffer | null {
  const stride = width * channels
  if (inflated.length < height * (stride + 1)) return null
  const pixels = Buffer.alloc(height * stride)
  let previous = Buffer.alloc(stride)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1)
    const filter = inflated[rowStart] ?? 0
    if (filter < 0 || filter > 4) return null
    const output = pixels.subarray(y * stride, (y + 1) * stride)
    unfilterRow(inflated.subarray(rowStart + 1, rowStart + 1 + stride), previous, output, filter, channels)
    previous = output
  }
  return pixels
}

function rgbaFromPixels(pixels: Buffer, width: number, height: number, colorType: number): Buffer {
  const data = Buffer.alloc(width * height * 4)
  for (let index = 0; index < width * height; index += 1) {
    const target = index * 4
    if (colorType === 6) pixels.copy(data, target, index * 4, index * 4 + 4)
    else if (colorType === 2) {
      pixels.copy(data, target, index * 3, index * 3 + 3)
      data[target + 3] = 255
    } else if (colorType === 0) {
      const gray = pixels[index] ?? 0
      data.fill(gray, target, target + 3)
      data[target + 3] = 255
    } else {
      const gray = pixels[index * 2] ?? 0
      data.fill(gray, target, target + 3)
      data[target + 3] = pixels[index * 2 + 1] ?? 0
    }
  }
  return data
}

/** 同步解码 8 位非隔行 RGB/RGBA/灰度 PNG；未知格式返回 null，由调用方要求重新选择。 */
export function decodePngRgba(bytes: Buffer): DecodedRgba | null {
  const chunks = readPngChunks(bytes)
  if (chunks === null) return null
  const channels = COLOR_CHANNELS[chunks.colorType]
  if (channels === undefined) return null
  let inflated: Buffer
  try {
    inflated = inflateSync(Buffer.concat(chunks.idat))
  } catch {
    return null
  }
  const pixels = unfilterPixels(inflated, chunks.width, chunks.height, channels)
  if (pixels === null) return null
  return {
    width: chunks.width,
    height: chunks.height,
    data: rgbaFromPixels(pixels, chunks.width, chunks.height, chunks.colorType)
  }
}

let crcTable: Uint32Array | null = null

function crc32(bytes: Buffer): number {
  if (crcTable === null) {
    crcTable = new Uint32Array(256)
    for (let index = 0; index < 256; index += 1) {
      let value = index
      for (let bit = 0; bit < 8; bit += 1) {
        value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
      }
      crcTable[index] = value >>> 0
    }
  }
  let crc = 0xffffffff
  for (const byte of bytes) crc = (crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8)) >>> 0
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

export function encodePngRgba(width: number, height: number, data: Buffer): Buffer {
  const stride = width * 4
  const raw = Buffer.alloc(height * (stride + 1))
  for (let y = 0; y < height; y += 1) {
    raw[y * (stride + 1)] = 0
    data.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = 0
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0))
  ])
}
