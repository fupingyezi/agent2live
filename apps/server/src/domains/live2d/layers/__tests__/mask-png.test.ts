import { deflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { decodePngRgba, encodePngRgba } from '../mask-png'

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const CHANNELS: Readonly<Record<number, number>> = { 0: 1, 2: 3, 4: 2, 6: 4 }

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff
  for (const byte of bytes) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc & 1) === 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function chunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length, 0)
  const typeBytes = Buffer.from(type, 'ascii')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([typeBytes, data])), 0)
  return Buffer.concat([length, typeBytes, data, crc])
}

function paeth(left: number, up: number, upLeft: number): number {
  const estimate = left + up - upLeft
  const leftDistance = Math.abs(estimate - left)
  const upDistance = Math.abs(estimate - up)
  const upLeftDistance = Math.abs(estimate - upLeft)
  if (leftDistance <= upDistance && leftDistance <= upLeftDistance) return left
  return upDistance <= upLeftDistance ? up : upLeft
}

function predictorOf(filter: number, left: number, up: number, upLeft: number): number {
  switch (filter) {
    case 1:
      return left
    case 2:
      return up
    case 3:
      return Math.floor((left + up) / 2)
    case 4:
      return paeth(left, up, upLeft)
    default:
      return 0
  }
}

function filterRow(raw: Buffer, previous: Buffer, channels: number, filter: number): Buffer {
  const output = Buffer.alloc(raw.length + 1)
  output[0] = filter
  for (let index = 0; index < raw.length; index += 1) {
    const left = index >= channels ? (raw[index - channels] ?? 0) : 0
    const up = previous[index] ?? 0
    const upLeft = index >= channels ? (previous[index - channels] ?? 0) : 0
    output[index + 1] = ((raw[index] ?? 0) - predictorOf(filter, left, up, upLeft)) & 0xff
  }
  return output
}

interface PngSpec {
  width: number
  height: number
  colorType: number
  rows: Buffer[]
  filters?: number[]
  bitDepth?: number
  interlace?: number
}

/** 直接拼装最小 PNG，用例可控制颜色类型、位深、隔行和行过滤器。 */
function buildPng(spec: PngSpec): Buffer {
  const channels = CHANNELS[spec.colorType] ?? 1
  const filters = spec.filters ?? spec.rows.map(() => 0)
  const filtered: Buffer[] = []
  let previous: Buffer = Buffer.alloc(spec.rows[0]?.length ?? 0)
  for (let y = 0; y < spec.rows.length; y += 1) {
    filtered.push(filterRow(spec.rows[y]!, previous, channels, filters[y] ?? 0))
    previous = spec.rows[y]!
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(spec.width, 0)
  ihdr.writeUInt32BE(spec.height, 4)
  ihdr[8] = spec.bitDepth ?? 8
  ihdr[9] = spec.colorType
  ihdr[10] = 0
  ihdr[11] = 0
  ihdr[12] = spec.interlace ?? 0
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(Buffer.concat(filtered))),
    chunk('IEND', Buffer.alloc(0))
  ])
}

describe('mask-png codec', () => {
  it('round-trips RGBA pixels through encodePngRgba', () => {
    const pixels = Buffer.from([1, 2, 3, 4, 250, 251, 252, 253, 10, 20, 30, 40, 200, 100, 50, 0])
    expect(decodePngRgba(encodePngRgba(2, 2, pixels))).toEqual({
      width: 2,
      height: 2,
      data: pixels
    })
  })

  it('decodes every row filter type for truecolor rows', () => {
    const top = Buffer.from([10, 20, 30, 40, 50, 60, 70, 80, 90])
    const bottom = Buffer.from([15, 25, 35, 45, 55, 65, 75, 85, 95])
    const expected = Buffer.from([
      10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 15, 25, 35, 255, 45, 55, 65, 255, 75, 85, 95, 255
    ])
    for (let filter = 0; filter <= 4; filter += 1) {
      const png = buildPng({
        width: 3,
        height: 2,
        colorType: 2,
        rows: [top, bottom],
        filters: [filter, filter]
      })
      expect(decodePngRgba(png)?.data).toEqual(expected)
    }
  })

  it('expands grayscale and grayscale-alpha pixels to RGBA', () => {
    const gray = buildPng({ width: 2, height: 1, colorType: 0, rows: [Buffer.from([12, 240])] })
    expect(decodePngRgba(gray)?.data).toEqual(Buffer.from([12, 12, 12, 255, 240, 240, 240, 255]))
    const grayAlpha = buildPng({
      width: 2,
      height: 1,
      colorType: 4,
      rows: [Buffer.from([12, 50, 240, 0])]
    })
    expect(decodePngRgba(grayAlpha)?.data).toEqual(Buffer.from([12, 12, 12, 50, 240, 240, 240, 0]))
  })

  it('rejects palette, 16-bit, interlaced and malformed PNGs', () => {
    const palette = buildPng({ width: 1, height: 1, colorType: 3, rows: [Buffer.from([0])] })
    expect(decodePngRgba(palette)).toBeNull()
    const deep = buildPng({ width: 1, height: 1, colorType: 2, bitDepth: 16, rows: [Buffer.alloc(6)] })
    expect(decodePngRgba(deep)).toBeNull()
    const interlaced = buildPng({
      width: 1,
      height: 1,
      colorType: 2,
      interlace: 1,
      rows: [Buffer.from([1, 2, 3])]
    })
    expect(decodePngRgba(interlaced)).toBeNull()
    const badFilter = buildPng({
      width: 1,
      height: 1,
      colorType: 2,
      rows: [Buffer.from([1, 2, 3])],
      filters: [5]
    })
    expect(decodePngRgba(badFilter)).toBeNull()
    const valid = encodePngRgba(1, 1, Buffer.from([1, 2, 3, 4]))
    expect(decodePngRgba(Buffer.from('not a png'))).toBeNull()
    expect(decodePngRgba(valid.subarray(0, valid.length - 4))).toBeNull()
  })
})
