import { protocol } from 'electron'
import { readFile } from 'node:fs/promises'
import { cubismCorePath } from './cubism-core'

const CORE_SCHEME = 'agent2live-core'

export const CUBISM_CORE_URL = `${CORE_SCHEME}://core/live2dcubismcore.min.js`

/** 用户导入的 Cubism Core 位于应用数据目录，通过受控协议提供给 renderer 和 pet。 */
export function registerCoreProtocol(dataDir: string): void {
  protocol.handle(CORE_SCHEME, async (request) => {
    const url = new URL(request.url)
    if (url.hostname !== 'core' || url.pathname !== '/live2dcubismcore.min.js') {
      return new Response('not found', { status: 404 })
    }
    try {
      return new Response(await readFile(cubismCorePath(dataDir)), {
        status: 200,
        headers: {
          'content-type': 'text/javascript; charset=utf-8',
          'cache-control': 'no-store',
          'access-control-allow-origin': '*'
        }
      })
    } catch {
      return new Response('not found', { status: 404 })
    }
  })
}
