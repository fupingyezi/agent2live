import { createHash } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { writePsdBuffer } from 'ag-psd'
import { AppError } from '../../../src/platform/errors'
import {
  PsdParseError,
  parsePsdBytes,
  type ParsedPsd,
  type PsdLimits
} from '../../../src/domains/live2d/layers/psd-parser'
import { parsePsdInWorker, type PsdWorkerHandle } from '../../../src/domains/live2d/layers/psd-worker-client'
import { PsdAssetService } from '../../../src/domains/live2d/layers/psd-assets'
import { createTestApp, type TestApp } from '../../helpers/app'
import {
  PSD_FIXTURE_HEIGHT,
  PSD_FIXTURE_LAYER_NAMES,
  PSD_FIXTURE_WIDTH,
  buildPsdWithLayerNames,
  buildPsdWithVectorMask,
  fixturePsdBytes,
  tinyPsdBytes
} from '../../helpers/live2d-psd-fixture'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function expectPng(bytes: Buffer | Uint8Array): void {
  expect(Buffer.from(bytes).subarray(0, 8)).toEqual(PNG_SIGNATURE)
}

function pngSize(bytes: Buffer | Uint8Array): { width: number; height: number } {
  const view = Buffer.from(bytes).subarray(0, 24)
  return { width: view.readUInt32BE(16), height: view.readUInt32BE(20) }
}

function readParseError(run: () => unknown): PsdParseError {
  try {
    run()
  } catch (error) {
    if (error instanceof PsdParseError) return error
    throw error
  }
  throw new Error('expected the PSD parser to fail')
}

async function readAppError(run: Promise<unknown>): Promise<AppError> {
  try {
    await run
  } catch (error) {
    if (error instanceof AppError) return error
    throw error
  }
  throw new Error('expected an AppError')
}

describe('PSD parser', () => {
  let parsed: ParsedPsd

  beforeAll(() => {
    parsed = parsePsdBytes({ bytes: fixturePsdBytes() })
  })

  it('reads document size and preserves PSD layer order', () => {
    expect(parsed.width).toBe(PSD_FIXTURE_WIDTH)
    expect(parsed.height).toBe(PSD_FIXTURE_HEIGHT)
    expect(parsed.layerCount).toBe(PSD_FIXTURE_LAYER_NAMES.length)
    expect(parsed.layers.map((layer) => layer.name)).toEqual([...PSD_FIXTURE_LAYER_NAMES])
    expect(parsed.layers.map((layer) => layer.depth)).toEqual([0, 0, 0, 0, 0, 0, 1, 1, 0])
    expect(parsed.metadata).toEqual({ schemaVersion: 'live2d-psd-import/1', layerCount: 9 })
  })

  it('records visibility, opacity, blend mode, bounds and layer kinds', () => {
    const byName = new Map(parsed.layers.map((layer) => [layer.name, layer]))
    expect(byName.get('hair')).toMatchObject({
      visible: false,
      blendMode: 'multiply',
      kind: 'raster'
    })
    expect(byName.get('hair')?.opacity).toBeCloseTo(0.6, 2)
    expect(byName.get('eyes')?.opacity).toBeCloseTo(0.9, 2)
    expect(byName.get('face')).toMatchObject({
      visible: true,
      bounds: { left: 252, top: 140, right: 772, bottom: 700 }
    })
    expect(byName.get('extras')?.kind).toBe('group')
    expect(byName.get('note')?.kind).toBe('text')
    expect(byName.get('adjust')?.kind).toBe('adjustment')
    expect(parsed.layers.every((layer) => layer.id.length > 0)).toBe(true)
    expect(new Set(parsed.layers.map((layer) => layer.id)).size).toBe(parsed.layers.length)
  })

  it('guesses semantic roles from layer names', () => {
    const roles = new Map(parsed.layers.map((layer) => [layer.name, layer.roleGuesses]))
    expect(roles.get('body')).toContain('body')
    expect(roles.get('face')).toContain('face')
    expect(roles.get('hair')).toContain('hair_front')
    expect(roles.get('hair')).toContain('hair_back')
    expect(roles.get('eyes')).toContain('eyes')
    expect(roles.get('mouth')).toContain('mouth')
    expect(roles.get('note')).toEqual([])
  })

  it('normalizes every layer and the composite into PNG previews', () => {
    expectPng(parsed.compositePreview)
    for (const layer of parsed.layers) expectPng(layer.preview)
  })

  it('keeps native layer pixels and bbox-sized previews', () => {
    const byName = new Map(parsed.layers.map((layer) => [layer.name, layer]))
    const face = byName.get('face')!
    expect(face.pixel).not.toBeNull()
    expect(pngSize(face.pixel!)).toEqual({ width: 520, height: 560 })
    expect(pngSize(face.preview)).toEqual({ width: 238, height: 256 })

    // 细长图层：像素资产保持原生尺寸，预览为满足素材服务最小边长而放大到 64。
    const eyebrows = byName.get('eyebrows')!
    expect(pngSize(eyebrows.pixel!)).toEqual({ width: 320, height: 36 })
    expect(pngSize(eyebrows.preview)).toEqual({ width: 256, height: 64 })

    // 组与无像素的调整层只保留透明预览占位。
    for (const name of ['extras', 'adjust']) {
      const layer = byName.get(name)!
      expect(layer.pixel).toBeNull()
      expect(pngSize(layer.preview)).toEqual({ width: 64, height: 64 })
    }
  })

  it('rejects layers whose native pixels exceed the layer pixel limit instead of scaling them', () => {
    const width = 2049
    const height = 8
    const data = new Uint8ClampedArray(width * height * 4)
    data.fill(200)
    const bytes = writePsdBuffer(
      {
        width,
        height,
        children: [
          {
            name: 'wide-layer',
            left: 0,
            top: 0,
            right: width,
            bottom: height,
            imageData: { width, height, data }
          }
        ]
      },
      { noBackground: true }
    )
    const error = readParseError(() => parsePsdBytes({ bytes }))
    expect(error.code).toBe('LIVE2D_PSD_LIMIT_EXCEEDED')
    expect(error.details).toMatchObject({ limit: 'width', value: width, max: 2048 })
  })

  it('is deterministic for identical bytes', () => {
    const bytes = tinyPsdBytes()
    const first = parsePsdBytes({ bytes })
    const second = parsePsdBytes({ bytes: Buffer.from(bytes) })
    const digest = (result: ParsedPsd): string => {
      const hash = createHash('sha256')
      hash.update(result.compositePreview)
      for (const layer of result.layers) {
        hash.update(layer.name)
        hash.update(layer.preview)
        if (layer.pixel !== null) hash.update(layer.pixel)
      }
      return hash.digest('hex')
    }
    expect(first.layers.map((layer) => layer.name)).toEqual(second.layers.map((layer) => layer.name))
    expect(digest(first)).toBe(digest(second))
  })

  it('rejects non-PSD bytes', () => {
    const error = readParseError(() => parsePsdBytes({ bytes: Buffer.from('not a psd at all') }))
    expect(error.code).toBe('LIVE2D_PSD_INVALID')
    expect(error.details).toEqual({ reasons: ['missing 8BPS signature'] })
  })

  it('falls back to a stable name for unnamed zero-area layers', () => {
    const flattened = writePsdBuffer({ width: 64, height: 64, children: [] }, { noBackground: true })
    const result = parsePsdBytes({ bytes: flattened })
    expect(result.layers.map((layer) => layer.name)).toEqual(['layer-1'])
    expect(result.layers[0]?.bounds).toEqual({ left: 0, top: 0, right: 0, bottom: 0 })
    expectPng(result.layers[0]!.preview)
  })

  it('rejects masks that cannot be normalized', () => {
    const error = readParseError(() => parsePsdBytes({ bytes: buildPsdWithVectorMask() }))
    expect(error.code).toBe('LIVE2D_PSD_INVALID')
    expect(JSON.stringify(error.details)).toMatch(/vector mask/i)
  })

  it('rejects path-like layer names', () => {
    const bytes = buildPsdWithLayerNames(['ok', 'face/left'])
    const error = readParseError(() => parsePsdBytes({ bytes }))
    expect(error.code).toBe('LIVE2D_PSD_INVALID')
    expect(JSON.stringify(error.details)).toMatch(/path separator/i)
    const windows = buildPsdWithLayerNames(['ok', 'face\\left'])
    expect(readParseError(() => parsePsdBytes({ bytes: windows })).code).toBe('LIVE2D_PSD_INVALID')
  })

  it('enforces byte, layer, dimension and decoded pixel limits', () => {
    const bytes = fixturePsdBytes()
    const cases: Array<{
      limits: Partial<PsdLimits>
      expected: { limit: string; value: number; max: number }
    }> = [
      { limits: { maxBytes: 1024 }, expected: { limit: 'bytes', value: bytes.length, max: 1024 } },
      { limits: { maxLayers: 6 }, expected: { limit: 'layers', value: 9, max: 6 } },
      { limits: { maxWidth: 512 }, expected: { limit: 'width', value: 1024, max: 512 } },
      { limits: { maxHeight: 512 }, expected: { limit: 'height', value: 1024, max: 512 } },
      {
        limits: { maxDecodedPixels: 1_200_000 },
        expected: { limit: 'decodedPixels', value: 1_339_776, max: 1_200_000 }
      }
    ]
    for (const { limits, expected } of cases) {
      const error = readParseError(() => parsePsdBytes({ bytes, limits }))
      expect(error.code).toBe('LIVE2D_PSD_LIMIT_EXCEEDED')
      expect(error.details).toEqual(expected)
    }
  })
})

interface FakeWorkerBehaviour {
  request: { type: string; bytes?: Uint8Array; limits?: Partial<PsdLimits> }
  emit(value: unknown): void
  fail(error: Error): void
  exit(code: number): void
}

function fakeWorkerFactory(
  run: (behaviour: FakeWorkerBehaviour) => void,
  state: { terminated: boolean }
): () => PsdWorkerHandle {
  return () => {
    const listeners = new Map<string, Array<(payload: unknown) => void>>()
    const dispatch = (event: string, payload: unknown): void => {
      queueMicrotask(() => {
        for (const listener of listeners.get(event) ?? []) listener(payload)
      })
    }
    return {
      postMessage(message) {
        run({
          request: message as FakeWorkerBehaviour['request'],
          emit: (value) => dispatch('message', value),
          fail: (error) => dispatch('error', error),
          exit: (code) => dispatch('exit', code)
        })
      },
      terminate() {
        state.terminated = true
      },
      on(event: string, listener: (...args: unknown[]) => void) {
        const entries = listeners.get(event) ?? []
        entries.push(listener as (payload: unknown) => void)
        listeners.set(event, entries)
      }
    }
  }
}

describe('PSD worker client', () => {
  it('runs the parser in the worker and normalizes cloned preview bytes', async () => {
    const behaviour = { request: { type: '' } as FakeWorkerBehaviour['request'] }
    const result = await parsePsdInWorker({
      bytes: tinyPsdBytes(),
      workerPath: '/virtual/psd-worker.cjs',
      timeoutMs: 2_000,
      createWorker: fakeWorkerFactory(
        (input) => {
          behaviour.request = input.request
          input.emit({
            ok: true,
            result: parsePsdBytes({ bytes: Buffer.from(input.request.bytes!) })
          })
        },
        { terminated: false }
      )
    })
    expect(behaviour.request.type).toBe('parse')
    expect(result.layers.map((layer) => layer.name)).toEqual(['body', 'face'])
    expect(Buffer.isBuffer(result.compositePreview)).toBe(true)
    expect(Buffer.isBuffer(result.layers[0]!.preview)).toBe(true)
    expect(Buffer.isBuffer(result.layers[0]!.pixel)).toBe(true)
  })

  it('terminates a worker that exceeds the timeout', async () => {
    const state = { terminated: false }
    const started = Date.now()
    const error = await readAppError(
      parsePsdInWorker({
        bytes: tinyPsdBytes(),
        workerPath: '/virtual/psd-worker.cjs',
        timeoutMs: 40,
        createWorker: fakeWorkerFactory(() => undefined, state)
      })
    )
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(state.terminated).toBe(true)
    expect(error.code).toBe('LIVE2D_PSD_PARSE_FAILED')
    expect(JSON.stringify(error.details)).toMatch(/timed out/i)
  })

  it('maps worker crashes and early exits to parse failures', async () => {
    const crash = await readAppError(
      parsePsdInWorker({
        bytes: tinyPsdBytes(),
        workerPath: '/virtual/psd-worker.cjs',
        timeoutMs: 2_000,
        createWorker: fakeWorkerFactory((input) => input.fail(new Error('boom')), {
          terminated: false
        })
      })
    )
    expect(crash.code).toBe('LIVE2D_PSD_PARSE_FAILED')
    expect(JSON.stringify(crash.details)).toMatch(/boom/)

    const exited = await readAppError(
      parsePsdInWorker({
        bytes: tinyPsdBytes(),
        workerPath: '/virtual/psd-worker.cjs',
        timeoutMs: 2_000,
        createWorker: fakeWorkerFactory((input) => input.exit(3), { terminated: false })
      })
    )
    expect(exited.code).toBe('LIVE2D_PSD_PARSE_FAILED')
    expect(JSON.stringify(exited.details)).toMatch(/exit/i)
  })

  it('propagates structured worker limits and rejects malformed results', async () => {
    const limited = await readAppError(
      parsePsdInWorker({
        bytes: tinyPsdBytes(),
        workerPath: '/virtual/psd-worker.cjs',
        timeoutMs: 2_000,
        createWorker: fakeWorkerFactory(
          (input) =>
            input.emit({
              ok: false,
              code: 'LIVE2D_PSD_LIMIT_EXCEEDED',
              message: 'too many layers',
              details: { limit: 'layers', value: 300, max: 256 }
            }),
          { terminated: false }
        )
      })
    )
    expect(limited.code).toBe('LIVE2D_PSD_LIMIT_EXCEEDED')
    expect(limited.details).toEqual({ limit: 'layers', value: 300, max: 256 })

    const malformed = await readAppError(
      parsePsdInWorker({
        bytes: tinyPsdBytes(),
        workerPath: '/virtual/psd-worker.cjs',
        timeoutMs: 2_000,
        createWorker: fakeWorkerFactory((input) => input.emit({ ok: true, result: { width: 10 } }), {
          terminated: false
        })
      })
    )
    expect(malformed.code).toBe('LIVE2D_PSD_PARSE_FAILED')
    expect(JSON.stringify(malformed.details)).toMatch(/invalid worker result/i)
  })
})

describe('PsdAssetService', () => {
  let app: TestApp | null = null

  beforeAll(async () => {
    app = await createTestApp()
  })

  afterAll(async () => {
    await app?.close()
    app = null
  })

  function service(ctx: TestApp, parse?: PsdAssetServiceTestParse): PsdAssetService {
    return new PsdAssetService({
      db: ctx.db,
      blobs: ctx.services.blobs,
      assets: ctx.services.assets,
      clock: ctx.clock,
      parse: parse ?? (async (input) => parsePsdBytes(input))
    })
  }

  it('deduplicates identical PSD bytes and persists layer preview assets once', async () => {
    const ctx = app!
    let parses = 0
    const psd = service(ctx, async (input) => {
      parses += 1
      return parsePsdBytes(input)
    })
    const bytes = fixturePsdBytes()
    const assetsBefore = (ctx.db.prepare('select count(*) as total from assets').get() as { total: number })
      .total

    const first = await psd.ingest({ bytes, originalName: 'character.psd' })
    const assetsAfterFirst = (
      ctx.db.prepare('select count(*) as total from assets').get() as { total: number }
    ).total
    const second = await psd.ingest({ bytes: Buffer.from(bytes), originalName: 'renamed.psd' })

    expect(second.id).toBe(first.id)
    expect(second.sha256).toBe(first.sha256)
    expect(parses).toBe(1)
    expect(second.metadata.originalName).toBe('character.psd')
    const rows = ctx.db.prepare('select * from live2d_psd_assets').all()
    expect(rows).toHaveLength(1)
    expect(assetsAfterFirst).toBeGreaterThan(assetsBefore)
    expect((ctx.db.prepare('select count(*) as total from assets').get() as { total: number }).total).toBe(
      assetsAfterFirst
    )
    expect(first.id).toMatch(/^psd_[0-9A-HJKMNP-TV-Z]{26}$/)
    expect(first.width).toBe(PSD_FIXTURE_WIDTH)
    expect(first.height).toBe(PSD_FIXTURE_HEIGHT)
    expect(first.layerCount).toBe(PSD_FIXTURE_LAYER_NAMES.length)
    expect(first.metadata.layers.map((layer) => layer.name)).toEqual([...PSD_FIXTURE_LAYER_NAMES])
    expect(first.createdAt).toBe(ctx.clock.now())
    const previewIds = first.metadata.layers.flatMap((layer) =>
      layer.previewAssetId ? [layer.previewAssetId] : []
    )
    expect(previewIds).toHaveLength(PSD_FIXTURE_LAYER_NAMES.length)
    const pixelIds = first.metadata.layers.flatMap((layer) =>
      layer.pixelAssetId ? [layer.pixelAssetId] : []
    )
    expect(pixelIds).toHaveLength(PSD_FIXTURE_LAYER_NAMES.length - 2)
    const compositeId = first.metadata.compositePreviewAssetId
    expect(compositeId).toBeDefined()
    const referenced = [...new Set([...previewIds, ...pixelIds, compositeId!])]
    expect(ctx.services.assets.listByIds(referenced)).toHaveLength(referenced.length)
    const bodyPixelId = first.metadata.layers.find((layer) => layer.name === 'body')?.pixelAssetId
    expect(bodyPixelId).toBeDefined()
    const bodyPixel = ctx.services.assets.getAsset(bodyPixelId!)
    expect({ width: bodyPixel.width, height: bodyPixel.height }).toEqual({
      width: PSD_FIXTURE_WIDTH,
      height: PSD_FIXTURE_HEIGHT
    })
    expect(first.sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(ctx.services.blobs.listHashes()).toContain(first.sha256)
    const row = ctx.db
      .prepare('select byte_size, storage_key, metadata_json from live2d_psd_assets where id = ?')
      .get(first.id) as { byte_size: number; storage_key: string; metadata_json: string }
    expect(row.byte_size).toBe(bytes.length)
    expect(row.storage_key).toContain(first.sha256)
    expect(row.metadata_json.length).toBeLessThan(65_536)
    expect(row.metadata_json).not.toContain('8BPS')
  })

  it('reparses assets whose stored metadata predates the current parser version', async () => {
    const ctx = app!
    let parses = 0
    const psd = service(ctx, async (input) => {
      parses += 1
      return parsePsdBytes(input)
    })
    const bytes = buildPsdWithLayerNames(['body', 'face', 'eyes', 'mouth'])
    const first = await psd.ingest({ bytes, originalName: 'legacy.psd' })
    const legacy: Record<string, unknown> = { ...first.metadata }
    delete legacy.parserVersion
    legacy.layers = first.metadata.layers.map((layer) => {
      const copy: Record<string, unknown> = { ...layer }
      delete copy.pixelAssetId
      return copy
    })
    ctx.db
      .prepare('update live2d_psd_assets set metadata_json = ? where id = ?')
      .run(JSON.stringify(legacy), first.id)

    const reparsed = await psd.ingest({ bytes, originalName: 'legacy.psd' })
    expect(reparsed.id).toBe(first.id)
    expect(reparsed.metadata.parserVersion).toBe(2)
    expect(reparsed.metadata.layers.some((layer) => layer.pixelAssetId !== undefined)).toBe(true)
    expect(parses).toBe(2)
  })

  it('rejects extension mismatches and bad magic before parsing', async () => {
    let parses = 0
    const psd = service(app!, async (input) => {
      parses += 1
      return parsePsdBytes(input)
    })
    const extension = await readAppError(
      psd.ingest({ bytes: fixturePsdBytes(), originalName: 'character.png' })
    )
    expect(extension.code).toBe('LIVE2D_PSD_INVALID')
    expect(JSON.stringify(extension.details)).toMatch(/\.psd/i)

    const psb = await readAppError(psd.ingest({ bytes: fixturePsdBytes(), originalName: 'character.psb' }))
    expect(psb.code).toBe('LIVE2D_PSD_INVALID')

    const magic = await readAppError(
      psd.ingest({ bytes: Buffer.from('not a psd'), originalName: 'character.psd' })
    )
    expect(magic.code).toBe('LIVE2D_PSD_INVALID')
    expect(JSON.stringify(magic.details)).toMatch(/8BPS/)

    const nested = await readAppError(
      psd.ingest({ bytes: fixturePsdBytes(), originalName: '../character.psd' })
    )
    expect(nested.code).toBe('LIVE2D_PSD_INVALID')

    const empty = await readAppError(psd.ingest({ bytes: Buffer.alloc(0), originalName: 'a.psd' }))
    expect(empty.code).toBe('LIVE2D_PSD_INVALID')
    expect(parses).toBe(0)
  })

  it('stores no blob when parsing fails', async () => {
    const ctx = app!
    const psd = service(ctx)
    const broken = Buffer.concat([Buffer.from('8BPS', 'ascii'), Buffer.alloc(64, 1)])
    const sha256 = createHash('sha256').update(broken).digest('hex')
    const failure = await psd.ingest({ bytes: broken, originalName: 'broken.psd' }).then(
      () => null,
      (error: unknown) => error
    )
    expect(failure).toBeInstanceOf(PsdParseError)
    expect((failure as PsdParseError).code).toBe('LIVE2D_PSD_PARSE_FAILED')
    expect(ctx.services.blobs.listHashes()).not.toContain(sha256)
    expect(
      ctx.db.prepare('select count(*) as total from live2d_psd_assets where sha256 = ?').get(sha256)
    ).toEqual({ total: 0 })
  })

  it('accepts uppercase .PSD names and uses the parsed layer facts for metadata', async () => {
    const psd = service(app!)
    const dto = await psd.ingest({ bytes: tinyPsdBytes(), originalName: 'PORTRAIT.PSD' })
    expect(dto.metadata.originalName).toBe('PORTRAIT.PSD')
    expect(dto.metadata.layers.map((layer) => layer.name)).toEqual(['body', 'face'])
    for (const layer of dto.metadata.layers) {
      expect(layer.previewAssetId).toBeDefined()
      expect(layer.previewAssetId).toMatch(/^ast_/)
    }
  })
})

type PsdAssetServiceTestParse = ConstructorParameters<typeof PsdAssetService>[0]['parse']
