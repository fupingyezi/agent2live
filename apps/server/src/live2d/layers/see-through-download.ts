import { SEE_THROUGH_MAX_PSD_BYTES } from '@agent2live/contracts'

export interface ReadLimitedBodyOptions {
  maxBytes?: number
  /** 任务结果声明的字节数；超过它同样在读完前中止。 */
  declaredBytes?: number | null
  tooLarge: (reason: string) => Error
  sizeMismatch: (reason: string) => Error
}

function chunkBuffer(value: Uint8Array): Buffer {
  return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
}

/**
 * 远程 PSD 只按声明大小流式读取：content-length 先挡一次，累计字节超过上限或声明值时
 * 立即取消读取。调用方把两类错误分别映射为稳定的输出无效错误。
 */
export async function readLimitedResponseBytes(
  response: Response,
  options: ReadLimitedBodyOptions
): Promise<Buffer> {
  const maxBytes = options.maxBytes ?? SEE_THROUGH_MAX_PSD_BYTES
  const declared = options.declaredBytes ?? null
  if (declared !== null && declared > maxBytes) throw options.tooLarge('psd_too_large')
  const contentLength = Number(response.headers.get('content-length'))
  if (Number.isFinite(contentLength) && contentLength > 0) {
    if (contentLength > maxBytes) throw options.tooLarge('psd_too_large')
    if (declared !== null && contentLength > declared) throw options.sizeMismatch('psd_size_mismatch')
  }
  if (response.body === null) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      total += chunk.value.byteLength
      if (total > maxBytes) throw options.tooLarge('psd_too_large')
      if (declared !== null && total > declared) throw options.sizeMismatch('psd_size_mismatch')
      chunks.push(chunkBuffer(chunk.value))
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  return Buffer.concat(chunks, total)
}
