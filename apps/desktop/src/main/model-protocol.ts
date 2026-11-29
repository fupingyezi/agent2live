import { app, protocol } from 'electron'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  contentTypeFor,
  modelPathFromUrl,
  resolveContainedFileInRoots
} from '@agent2live/live2d-runtime/protocol'

const MODEL_SCHEME = 'agent2live-model'

export function registerModelScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: MODEL_SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true }
    }
  ])
}

/** 构建产物解压在数据目录下；协议根与用户配置的模型目录并列受信。 */
function live2dModelRoot(): string {
  const dataDir = process.env.AGENT2LIVE_DATA_DIR ?? app.getPath('userData')
  return join(dataDir, 'live2d-models')
}

export function registerModelProtocol(getRoot: () => string | null): void {
  protocol.handle(MODEL_SCHEME, async (request) => {
    try {
      const configured = getRoot()
      const roots = [...(configured === null ? [] : [configured]), live2dModelRoot()]
      const path = modelPathFromUrl(request.url)
      if (!path) return new Response('not found', { status: 404 })
      const file = resolveContainedFileInRoots(roots, path)
      if (!file) return new Response('not found', { status: 404 })
      const type = contentTypeFor(file)
      if (!type) return new Response('unsupported media type', { status: 415 })
      try {
        const bytes = await readFile(file)
        return new Response(bytes, {
          status: 200,
          headers: {
            'content-type': type,
            'cache-control': 'no-store',
            'access-control-allow-origin': '*'
          }
        })
      } catch {
        return new Response('not found', { status: 404 })
      }
    } catch {
      return new Response('not found', { status: 404 })
    }
  })
}
