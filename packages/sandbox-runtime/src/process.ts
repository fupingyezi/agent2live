import type { ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
export const MAX_LOG_BYTES = 64 * 1024

interface LogCollector {
  push(chunk: Buffer): void
  digest(): string
  preview(maxBytes: number): string
}

interface ChildWatch {
  intervalMs: number
  check: () => string | null
}

interface ChildOutcome {
  termination: 'timeout' | 'abort' | 'limit' | null
  limitDetail: string | null
  exitCode: number | null
  signal: string | null
  stdout: LogCollector
  stderr: LogCollector
}

function logPreview(chunks: readonly Buffer[], maxBytes: number): string {
  const buffer = Buffer.concat(chunks)
  if (buffer.length <= maxBytes) return buffer.toString('utf8')
  let end = maxBytes
  while (end > 0 && (buffer[end]! & 0xc0) === 0x80) end -= 1
  return buffer.subarray(0, end).toString('utf8')
}

function createLogCollector(): LogCollector {
  const chunks: Buffer[] = []
  let size = 0
  return {
    push(chunk) {
      if (size >= MAX_LOG_BYTES) return
      const remaining = MAX_LOG_BYTES - size
      const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk
      chunks.push(slice)
      size += slice.length
    },
    digest() {
      return createHash('sha256').update(Buffer.concat(chunks)).digest('hex')
    },
    preview(maxBytes) {
      return logPreview(chunks, maxBytes)
    }
  }
}

export function killProcessGroup(child: ChildProcess): void {
  const pid = child.pid
  if (pid !== undefined) {
    try {
      process.kill(-pid, 'SIGKILL')
      return
    } catch {
      // 进程组已消失或尚未建立；退回单进程终止，close 仍会到达。
    }
  }
  try {
    child.kill('SIGKILL')
  } catch {
    // 已经退出时无需处理。
  }
}

function startWatch(watch: ChildWatch | undefined, onLimit: (detail: string) => void) {
  if (watch === undefined) return null
  const timer = setInterval(() => {
    let detail: string | null = null
    try {
      detail = watch.check()
    } catch {
      detail = null
    }
    if (detail !== null) onLimit(detail)
  }, watch.intervalMs)
  timer.unref?.()
  return timer
}

export function waitForChild(
  child: ChildProcess,
  timeoutMs: number,
  signal: AbortSignal,
  watch?: ChildWatch
): Promise<ChildOutcome> {
  return new Promise((resolvePromise, rejectPromise) => {
    const stdout = createLogCollector()
    const stderr = createLogCollector()
    let termination: ChildOutcome['termination'] = null
    let limitDetail: string | null = null
    let settled = false
    let timer: NodeJS.Timeout | null = null
    let watchTimer: NodeJS.Timeout | null = null
    let onAbort = (): void => undefined
    const beginSettlement = (): boolean => {
      if (settled) return false
      settled = true
      if (timer !== null) clearTimeout(timer)
      if (watchTimer !== null) clearInterval(watchTimer)
      signal.removeEventListener('abort', onAbort)
      return true
    }
    const settle = (outcome: ChildOutcome): void => {
      if (beginSettlement()) resolvePromise(outcome)
    }
    const fail = (error: unknown): void => {
      if (beginSettlement()) rejectPromise(error)
    }
    const terminate = (reason: 'timeout' | 'abort' | 'limit'): void => {
      if (termination !== null) return
      termination = reason
      killProcessGroup(child)
    }
    onAbort = () => terminate('abort')
    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    })
    child.on('error', fail)
    child.on('close', (code, closeSignal) => {
      settle({ termination, limitDetail, exitCode: code, signal: closeSignal, stdout, stderr })
    })
    timer = setTimeout(() => terminate('timeout'), timeoutMs)
    watchTimer = startWatch(watch, (detail) => {
      limitDetail = detail
      terminate('limit')
    })
    // 极端情况下 close 可能在注册回调时同步到达；此时不再挂 abort 监听，也不再保留定时器。
    if (settled) {
      clearTimeout(timer)
      timer = null
      if (watchTimer !== null) {
        clearInterval(watchTimer)
        watchTimer = null
      }
    } else {
      signal.addEventListener('abort', onAbort, { once: true })
      if (signal.aborted) terminate('abort')
    }
  })
}
