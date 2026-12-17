/** 合并多个中止信号并保留清理句柄：任一来源中止都会触发组合信号。 */
export function combineSignals(signals: readonly AbortSignal[]): {
  signal: AbortSignal
  dispose: () => void
} {
  const controller = new AbortController()
  const listeners: Array<{ signal: AbortSignal; listener: () => void }> = []
  const abort = (): void => {
    if (!controller.signal.aborted) controller.abort()
  }
  for (const signal of signals) {
    if (signal.aborted) {
      abort()
      break
    }
    const listener = (): void => abort()
    signal.addEventListener('abort', listener, { once: true })
    listeners.push({ signal, listener })
  }
  return {
    signal: controller.signal,
    dispose() {
      for (const entry of listeners) entry.signal.removeEventListener('abort', entry.listener)
      listeners.length = 0
    }
  }
}
