/** 心跳定时器接口；测试注入假实现推进时间，生产使用全局定时器。 */
export interface HarnessTimers {
  setInterval(handler: () => void, ms: number): unknown
  clearInterval(handle: unknown): void
}

/** 固定间隔等待；终态与事件订阅的兜底轮询都依赖它。 */
export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/** 轮询间隔可被订阅方中止：中止时立即结束等待，让生成器下一轮检查并退出。 */
export function pause(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return delay(ms)
  const abortSignal = signal
  if (abortSignal.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    function finish(): void {
      if (timer !== undefined) clearTimeout(timer)
      abortSignal.removeEventListener('abort', finish)
      resolve()
    }
    timer = setTimeout(finish, ms)
    abortSignal.addEventListener('abort', finish, { once: true })
  })
}
