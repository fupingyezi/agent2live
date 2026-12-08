let corePromise: Promise<void> | null = null

function injectScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = src
    script.onload = () => resolve()
    script.onerror = () => reject(new Error('LIVE2D_CORE_MISSING'))
    document.head.appendChild(script)
  })
}

export function loadCubismCore(primaryUrl?: string): Promise<void> {
  corePromise ??= (async () => {
    if (!('Live2DCubismCore' in window)) {
      const bundled = new URL('../live2d/live2dcubismcore.min.js', document.baseURI).href
      const candidates = [
        bundled,
        ...(primaryUrl === undefined || primaryUrl === bundled ? [] : [primaryUrl])
      ]
      let lastError: unknown = null
      for (const candidate of candidates) {
        try {
          await injectScript(candidate)
          if ('Live2DCubismCore' in window) break
        } catch (error) {
          lastError = error
        }
      }
      if (!('Live2DCubismCore' in window) && lastError !== null) throw lastError
    }
    if (!('Live2DCubismCore' in window)) throw new Error('LIVE2D_CORE_MISSING')
  })().catch((error: unknown) => {
    corePromise = null
    throw error
  })
  return corePromise
}

export function isCubismCoreLoaded(): boolean {
  return 'Live2DCubismCore' in window
}
