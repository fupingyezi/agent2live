import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { z } from 'zod'
import { AppError } from '../../../platform/errors'
import { PSD_LIMITS, type PsdLimits } from './psd-limits'
import type { ParsedPsd } from './psd-parser'

/** 解析包含逐层原生像素编码，超时同时覆盖解码与编码，只负责回收卡死的 worker。 */
export const PSD_WORKER_TIMEOUT_MS = 120_000

export interface PsdWorkerParseRequest {
  type: 'parse'
  bytes?: Uint8Array
  filePath?: string
  limits: PsdLimits
}

export type PsdWorkerResponse =
  | { ok: true; result: ParsedPsd }
  | { ok: false; code: string; message: string; details: Record<string, unknown> }

export type PsdWorkerEventListener = (payload: unknown) => void

/** worker_threads 的最小接口，测试可注入同形状的假实现。 */
export interface PsdWorkerHandle {
  postMessage(message: unknown): void
  terminate(): unknown
  on(event: 'message' | 'error' | 'exit', listener: PsdWorkerEventListener): unknown
}

export interface ParsePsdInWorkerInput {
  bytes: Buffer | Uint8Array
  limits?: Partial<PsdLimits>
  workerPath?: string
  timeoutMs?: number
  createWorker?: (workerPath: string) => PsdWorkerHandle
}

const previewBytesSchema = z.instanceof(Uint8Array)

const boundsSchema = z
  .object({
    left: z.number().int(),
    top: z.number().int(),
    right: z.number().int(),
    bottom: z.number().int()
  })
  .strict()

const parsedLayerSchema = z
  .object({
    id: z.string().min(1).max(32),
    name: z.string().min(1).max(255),
    kind: z.enum(['raster', 'text', 'adjustment', 'group']),
    depth: z.number().int().min(0).max(256),
    visible: z.boolean(),
    opacity: z.number().min(0).max(1),
    blendMode: z.string().min(1).max(40),
    bounds: boundsSchema,
    hasMask: z.boolean(),
    roleGuesses: z.array(z.string().min(1).max(40)).max(16),
    preview: previewBytesSchema,
    pixel: previewBytesSchema.nullable()
  })
  .strict()

const parsedPsdSchema = z
  .object({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    layerCount: z.number().int().positive().max(256),
    layers: z.array(parsedLayerSchema).min(1).max(256),
    compositePreview: previewBytesSchema,
    metadata: z
      .object({
        schemaVersion: z.literal('live2d-psd-import/1'),
        layerCount: z.number().int().positive().max(256)
      })
      .strict()
  })
  .strict()

const limitDetailsSchema = z
  .object({
    limit: z.enum(['bytes', 'layers', 'width', 'height', 'decodedPixels']),
    value: z.number().int().nonnegative(),
    max: z.number().int().positive()
  })
  .strict()

const invalidDetailsSchema = z
  .object({ reasons: z.array(z.string().min(1).max(120)).min(1).max(20) })
  .strict()

const parseFailedDetailsSchema = z.object({ reason: z.string().min(1).max(200) }).strict()

function toBuffer(bytes: Uint8Array): Buffer {
  if (Buffer.isBuffer(bytes)) return bytes
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

function normalizeParsedPsd(result: z.infer<typeof parsedPsdSchema>): ParsedPsd {
  return {
    width: result.width,
    height: result.height,
    layerCount: result.layerCount,
    compositePreview: toBuffer(result.compositePreview),
    metadata: result.metadata,
    layers: result.layers.map((layer) => ({
      ...layer,
      preview: toBuffer(layer.preview),
      pixel: layer.pixel === null ? null : toBuffer(layer.pixel)
    }))
  }
}

function parseWorkerResponse(payload: unknown): PsdWorkerResponse | null {
  if (typeof payload !== 'object' || payload === null) return null
  const candidate = payload as Record<string, unknown>
  if (candidate.ok === true) return candidate as unknown as PsdWorkerResponse
  if (candidate.ok === false && typeof candidate.code === 'string') {
    return candidate as unknown as PsdWorkerResponse
  }
  return null
}

function workerFailure(response: Extract<PsdWorkerResponse, { ok: false }>): AppError {
  const message = response.message.length > 0 ? response.message : 'PSD worker failed'
  if (response.code === 'LIVE2D_PSD_LIMIT_EXCEEDED') {
    const details = limitDetailsSchema.safeParse(response.details)
    if (details.success) return new AppError('LIVE2D_PSD_LIMIT_EXCEEDED', details.data)
  }
  if (response.code === 'LIVE2D_PSD_INVALID') {
    const details = invalidDetailsSchema.safeParse(response.details)
    if (details.success) return new AppError('LIVE2D_PSD_INVALID', details.data)
  }
  if (response.code === 'LIVE2D_PSD_PARSE_FAILED') {
    const details = parseFailedDetailsSchema.safeParse(response.details)
    if (details.success) return new AppError('LIVE2D_PSD_PARSE_FAILED', details.data)
  }
  return new AppError('LIVE2D_PSD_PARSE_FAILED', {
    reason: `PSD worker reported ${response.code}: ${message}`.slice(0, 200)
  })
}

function parseFailure(reason: string): AppError {
  return new AppError('LIVE2D_PSD_PARSE_FAILED', { reason: reason.slice(0, 200) })
}

function errorMessage(payload: unknown): string {
  if (payload instanceof Error) return payload.message
  return String(payload)
}

function resolvePsdWorkerPath(): string {
  const override = process.env.AGENT2LIVE_PSD_WORKER_PATH
  if (override) return override
  const candidates: string[] = []
  const entry = process.argv[1]
  if (entry) candidates.push(join(dirname(entry), 'psd-worker.cjs'))
  if (typeof __dirname === 'string') candidates.push(join(__dirname, 'psd-worker.cjs'))
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw parseFailure('PSD worker module is missing; build the server before importing PSD files')
}

function createNodeWorker(workerPath: string): PsdWorkerHandle {
  return new Worker(workerPath) as unknown as PsdWorkerHandle
}

function validateResult(payload: unknown, limits: PsdLimits): ParsedPsd | null {
  const parsed = parsedPsdSchema.safeParse(payload)
  if (!parsed.success) return null
  if (parsed.data.layers.length !== parsed.data.layerCount) return null
  if (parsed.data.metadata.layerCount !== parsed.data.layerCount) return null
  if (parsed.data.width > limits.maxWidth || parsed.data.height > limits.maxHeight) return null
  if (parsed.data.layers.length > limits.maxLayers) return null
  return normalizeParsedPsd(parsed.data)
}

/**
 * 在独立 worker 中解析 PSD：主线程只校验输入并把结构化结果挡在信任边界外，
 * 超时、崩溃和畸形结果都收敛为稳定的解析失败错误。
 */
export async function parsePsdInWorker(input: ParsePsdInWorkerInput): Promise<ParsedPsd> {
  const limits: PsdLimits = { ...PSD_LIMITS, ...input.limits }
  const workerPath = input.workerPath ?? resolvePsdWorkerPath()
  const createWorker = input.createWorker ?? createNodeWorker
  const timeoutMs = input.timeoutMs ?? PSD_WORKER_TIMEOUT_MS
  const bytes = input.bytes
  const worker = createWorker(workerPath)
  return new Promise<ParsedPsd>((resolve, reject) => {
    let settled = false
    const finish = (action: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      worker.terminate()
      action()
    }
    const timer = setTimeout(() => {
      finish(() => reject(parseFailure(`PSD worker timed out after ${timeoutMs}ms`)))
    }, timeoutMs)
    worker.on('message', (payload) => {
      const response = parseWorkerResponse(payload)
      if (!response) {
        finish(() => reject(parseFailure('invalid worker result')))
        return
      }
      if (!response.ok) {
        finish(() => reject(workerFailure(response)))
        return
      }
      const result = validateResult(response.result, limits)
      if (!result) {
        finish(() => reject(parseFailure('invalid worker result')))
        return
      }
      finish(() => resolve(result))
    })
    worker.on('error', (payload) => {
      finish(() => reject(parseFailure(`PSD worker failed: ${errorMessage(payload)}`)))
    })
    worker.on('exit', (payload) => {
      finish(() => reject(parseFailure(`PSD worker exited with code ${String(payload)}`)))
    })
    try {
      const request: PsdWorkerParseRequest = { type: 'parse', bytes, limits }
      worker.postMessage(request)
    } catch (error) {
      finish(() => reject(parseFailure(`PSD worker could not start: ${errorMessage(error)}`)))
    }
  })
}
