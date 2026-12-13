import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { expect, type ElectronApplication, type Page } from '@playwright/test'
import type { PetDto, PetModelImportResult } from '../../packages/contracts/src/pet'
import {
  buildZipArchive,
  type ModelArchiveEntry
} from '../../apps/server/src/domains/live2d/rig/model-archive'
import { ApiClient, uniqueKey } from './api'

const DEFAULT_MODEL_ROOT = join(process.cwd(), 'spikes', 'psd2live', 'work', 'cli-model')

const MODEL_ROOT = process.env.AGENT2LIVE_PET_MODEL_FIXTURE ?? DEFAULT_MODEL_ROOT

export interface ModelPackagePayload {
  name: string
  mimeType: string
  buffer: Buffer
  bytes: Uint8Array
}

export interface ImportedPetSeed {
  imported: PetModelImportResult
  pet: PetDto
}

function modelFiles(root: string, current = root): string[] {
  return readdirSync(current, { withFileTypes: true }).flatMap((entry) => {
    const absolute = join(current, entry.name)
    if (entry.isDirectory()) return modelFiles(root, absolute)
    return [relative(root, absolute).split(sep).join('/')]
  })
}

export function petModelFixtureAvailable(): boolean {
  try {
    return (
      statSync(join(MODEL_ROOT, 'fixture.model3.json')).isFile() &&
      statSync(join(MODEL_ROOT, 'fixture.moc3')).isFile()
    )
  } catch {
    return false
  }
}

/** 测试使用忽略入库的真实 Cubism fixture，运行时包仍走正式 ZIP 校验与 preview 解压。 */
export function modelPackagePayload(variant: string): ModelPackagePayload {
  if (!petModelFixtureAvailable()) {
    throw new Error(`pet model fixture is unavailable at ${MODEL_ROOT}`)
  }
  const entries: ModelArchiveEntry[] = modelFiles(MODEL_ROOT).map((path) => ({
    relativePath: path,
    bytes: readFileSync(join(MODEL_ROOT, path))
  }))
  entries.push({
    relativePath: `e2e/${createHash('sha256').update(variant).digest('hex').slice(0, 8)}.json`,
    bytes: new TextEncoder().encode(JSON.stringify({ variant }))
  })
  const bytes = buildZipArchive(entries)
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return {
    name: `pet-model-${variant}.zip`,
    mimeType: 'application/zip',
    buffer,
    bytes
  }
}

export async function createImportedPet(
  api: ApiClient,
  name: string,
  payload: ModelPackagePayload
): Promise<ImportedPetSeed> {
  const imported = (
    await api.uploadFile<PetModelImportResult>(
      '/api/v1/pet-model-imports',
      payload.bytes,
      payload.mimeType,
      payload.name,
      { 'idempotency-key': uniqueKey('pet-model-import') }
    )
  ).body
  const pet = (
    await api.json<PetDto>('POST', '/api/v1/pets', {
      headers: { 'idempotency-key': uniqueKey('pet-create') },
      body: {
        source: 'import',
        importId: imported.importId,
        name
      }
    })
  ).body
  return { imported, pet }
}

/**
 * 删除 B 的唯一 bundle 及可再生成目录；A 使用另一份带 variant 标记的 bundle，
 * 因而替换失败只会阻断 B，不影响当前运行的 A。
 */
export function corruptPetModelBundle(dataDir: string, bytes: Uint8Array, importId: string): void {
  const sha256 = createHash('sha256').update(Buffer.from(bytes)).digest('hex')
  rmSync(join(dataDir, 'model-bundles', `${sha256}.zip`), { force: true })
  rmSync(join(dataDir, 'live2d-models', importId), { recursive: true, force: true })
}

export async function waitForPetReady(page: Page): Promise<void> {
  await expect(page.locator('[data-testid="pet-ready"]')).toBeVisible({ timeout: 30_000 })
  await expect(page.locator('[data-testid="pet-canvas"]')).toHaveAttribute('data-model-ready', 'true', {
    timeout: 30_000
  })
  await expect
    .poll(async () => page.evaluate(() => Boolean(window.__agent2liveProbe)), { timeout: 30_000 })
    .toBe(true)
}

export function petBundleExists(dataDir: string, bytes: Uint8Array): boolean {
  const sha256 = createHash('sha256').update(Buffer.from(bytes)).digest('hex')
  return existsSync(join(dataDir, 'model-bundles', `${sha256}.zip`))
}

export async function createPetClickTarget(
  app: ElectronApplication,
  bounds: { x: number; y: number; width: number; height: number }
): Promise<{ id: number; page: Page }> {
  const id = await app.evaluate(async ({ BrowserWindow }, targetBounds) => {
    const window = new BrowserWindow({
      ...targetBounds,
      show: false,
      frame: false,
      hasShadow: false,
      skipTaskbar: true,
      acceptFirstMouse: true,
      alwaysOnTop: false,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false }
    })
    const html =
      '<!doctype html><html><body tabindex="0" style="margin:0;background:#cce8df" ' +
      "onmousedown=\"document.body.dataset.clicked='true';document.title='clicked'\">" +
      '<button style="margin:20px">' +
      'desktop target</button><script>' +
      "window.addEventListener('focus',()=>{document.body.dataset.clicked='true'})" +
      '</script></body></html>'
    await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
    window.setAlwaysOnTop(true, 'floating')
    window.showInactive()
    window.moveTop()
    return window.id
  }, bounds)
  const page = await expect
    .poll(() => app.windows().find((candidate) => candidate.url().startsWith('data:text/html')) ?? null, {
      timeout: 5_000
    })
    .not.toBeNull()
    .then(
      () =>
        app.windows().find((candidate): candidate is Page => candidate.url().startsWith('data:text/html'))!
    )
  await page.waitForLoadState('domcontentloaded')
  await expect(page.locator('body')).toHaveAttribute('tabindex', '0')
  return { id, page }
}

export async function closePetClickTarget(app: ElectronApplication, id: number): Promise<void> {
  await app.evaluate(({ BrowserWindow }, windowId) => {
    BrowserWindow.fromId(windowId)?.close()
  }, id)
}

/** macOS 先作为首版平台执行真正的系统级点击，避免 CDP 事件绕过原生穿透。 */
export function nativeClickAt(point: { x: number; y: number }): void {
  if (process.platform !== 'darwin') {
    throw new Error(`native desktop click is not implemented for ${process.platform}`)
  }
  execFileSync(
    'osascript',
    ['-e', `tell application "System Events" to click at {${Math.round(point.x)}, ${Math.round(point.y)}}`],
    { stdio: 'pipe' }
  )
}

export function nativeMoveAt(point: { x: number; y: number }): void {
  if (process.platform !== 'darwin') {
    throw new Error(`native desktop mouse move is not implemented for ${process.platform}`)
  }
  execFileSync(
    'python3',
    [
      '-c',
      [
        'import ctypes, sys',
        'bundle = ctypes.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")',
        'class Point(ctypes.Structure):',
        '    _fields_ = [("x", ctypes.c_double), ("y", ctypes.c_double)]',
        'bundle.CGEventCreateMouseEvent.restype = ctypes.c_void_p',
        'bundle.CGEventCreateMouseEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint32, Point, ctypes.c_uint32]',
        'bundle.CGEventPost.argtypes = [ctypes.c_uint32, ctypes.c_void_p]',
        'event = bundle.CGEventCreateMouseEvent(None, 5, Point(float(sys.argv[1]), float(sys.argv[2])), 0)',
        'bundle.CGEventPost(0, event)'
      ].join('\n'),
      String(Math.round(point.x)),
      String(Math.round(point.y))
    ],
    { stdio: 'pipe' }
  )
}
