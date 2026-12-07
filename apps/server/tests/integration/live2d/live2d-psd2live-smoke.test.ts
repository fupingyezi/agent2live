import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { writePsdBuffer, type Layer } from 'ag-psd'
import { describe, expect, it } from 'vitest'
import { connectPsd2Live } from '../../../src/domains/live2d/rig/psd2live-client'
import { validateModelBundle } from '../../../src/domains/live2d/rig/validation'

const SMOKE_ENABLED = process.env.AGENT2LIVE_PSD2LIVE_SMOKE === '1'

const SMOKE_TIMEOUT_MS = 180_000

function solidLayer(name: string, color: readonly [number, number, number, number]): Layer {
  const width = 64
  const height = 64
  const data = new Uint8ClampedArray(width * height * 4)
  for (let index = 0; index < data.length; index += 4) {
    data[index] = color[0]
    data[index + 1] = color[1]
    data[index + 2] = color[2]
    data[index + 3] = color[3]
  }
  return {
    name,
    left: 0,
    top: 0,
    right: width,
    bottom: height,
    imageData: { width, height, data }
  }
}

function tinyPsd(): Buffer {
  return writePsdBuffer(
    {
      width: 64,
      height: 64,
      children: [solidLayer('face', [242, 205, 180, 255]), solidLayer('body', [28, 86, 104, 255])]
    },
    { noBackground: true }
  )
}

async function walkFiles(root: string): Promise<string[]> {
  const files: string[] = []
  const visit = async (directory: string): Promise<void> => {
    const entries = await readdir(directory, { withFileTypes: true })
    for (const entry of entries) {
      const full = join(directory, entry.name)
      if (entry.isDirectory()) await visit(full)
      else if (entry.isFile()) files.push(relative(root, full).split('\\').join('/'))
    }
  }
  await visit(root)
  return files.sort()
}

/**
 * 真实 PSD2Live 冒烟只在显式开启时运行：导入一张微型 PSD，导出 moc3 文件族，
 * 再用构建期静态校验证明产物可被运行时加载。未开启时保留显式 skip，不冒充通过。
 */
describe.skipIf(!SMOKE_ENABLED)('live PSD2Live smoke', () => {
  it(
    'imports a tiny PSD and exports a loadable moc3 family',
    async () => {
      const url = process.env.PSD2LIVE_MCP_URL?.trim() ?? ''
      const token = process.env.PSD2LIVE_MCP_TOKEN?.trim() ?? ''
      if (url.length === 0 || token.length === 0) {
        throw new Error('AGENT2LIVE_PSD2LIVE_SMOKE=1 requires PSD2LIVE_MCP_URL and PSD2LIVE_MCP_TOKEN')
      }
      const root = await mkdtemp(join(tmpdir(), 'agent2live-psd2live-smoke-'))
      const exportDirectory = join(root, 'export')
      const psdPath = join(root, 'tiny.psd')
      const signal = AbortSignal.timeout(SMOKE_TIMEOUT_MS)
      const client = await connectPsd2Live({ url, token })
      try {
        await mkdir(exportDirectory, { recursive: true })
        await writeFile(psdPath, tinyPsd())
        const imported = await client.importPsd(
          { path: psdPath, discardUnsaved: true },
          { signal, timeoutMs: 30_000, waitTimeoutMs: SMOKE_TIMEOUT_MS }
        )
        expect(imported.projectId.length).toBeGreaterThan(0)
        expect(imported.state.length).toBeGreaterThan(0)

        const started = await client.exportTarget(
          { state: imported.state, target: 'moc3', outputDirectory: exportDirectory },
          { signal, timeoutMs: 30_000 }
        )
        const result = await client.waitForJob(started.jobId, {
          signal,
          timeoutMs: SMOKE_TIMEOUT_MS,
          maxWaitSliceMs: 30_000
        })
        expect(Array.isArray(result['files'])).toBe(true)

        const files = await walkFiles(exportDirectory)
        const modelEntry = files.find((file) => file.toLowerCase().endsWith('.model3.json'))
        expect(modelEntry).toBeDefined()
        expect(files.some((file) => file.toLowerCase().endsWith('.moc3'))).toBe(true)
        const model = JSON.parse(await readFile(join(exportDirectory, modelEntry!), 'utf8')) as {
          FileReferences?: { Motions?: Record<string, unknown> }
        }
        expect(Object.keys(model.FileReferences?.Motions ?? {})).toContain('Idle')

        const bundle = await Promise.all(
          files.map(async (file) => ({
            relativePath: file,
            bytes: new Uint8Array(await readFile(join(exportDirectory, file)))
          }))
        )
        const validation = validateModelBundle(bundle, {})
        expect(validation.blockers).toEqual([])
        expect(validation.entry).toBe(modelEntry)
        expect(validation.mocVersion).toBeGreaterThan(0)
      } finally {
        await client.close().catch(() => undefined)
        await rm(root, { recursive: true, force: true }).catch(() => undefined)
      }
    },
    SMOKE_TIMEOUT_MS + 60_000
  )
})
