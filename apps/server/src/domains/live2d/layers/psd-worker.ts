import { readFileSync } from 'node:fs'
import { parentPort } from 'node:worker_threads'
import { PsdParseError, parsePsdBytes } from './psd-parser'
import type { PsdWorkerParseRequest, PsdWorkerResponse } from './psd-worker-client'

function requestBytes(request: PsdWorkerParseRequest): Buffer {
  if (request.bytes) {
    return Buffer.from(request.bytes.buffer, request.bytes.byteOffset, request.bytes.byteLength)
  }
  if (request.filePath) return readFileSync(request.filePath)
  throw new PsdParseError('LIVE2D_PSD_INVALID', { reasons: ['worker request has no PSD bytes'] })
}

function handleRequest(request: PsdWorkerParseRequest): PsdWorkerResponse {
  try {
    const result = parsePsdBytes({ bytes: requestBytes(request), limits: request.limits })
    return { ok: true, result }
  } catch (error) {
    if (error instanceof PsdParseError) {
      return { ok: false, code: error.code, message: error.message, details: error.details }
    }
    const message = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      code: 'LIVE2D_PSD_PARSE_FAILED',
      message,
      details: { reason: message.slice(0, 200) || 'PSD worker failed' }
    }
  }
}

const port = parentPort

if (port) {
  port.on('message', (request: PsdWorkerParseRequest) => {
    port.postMessage(handleRequest(request))
  })
}
