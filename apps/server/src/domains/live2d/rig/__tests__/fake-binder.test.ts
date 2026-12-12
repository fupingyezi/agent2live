import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BinderBuildError } from '../binder'
import {
  FAKE_BINDER_VERSION,
  assertGoldenModelDir,
  createFakeBinder,
  resolveFakeBinderConfig
} from '../fake-binder'

const roots: string[] = []

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  roots.push(dir)
  return dir
}

function writeGoldenFamily(root: string): void {
  mkdirSync(join(root, 'textures'), { recursive: true })
  mkdirSync(join(root, 'motions'), { recursive: true })
  writeFileSync(
    join(root, 'model.model3.json'),
    JSON.stringify({
      Version: 3,
      FileReferences: {
        Moc: 'model.moc3',
        Textures: ['textures/texture_00.png'],
        Motions: { Idle: [{ File: 'motions/idle.motion3.json' }] }
      },
      Groups: [{ Target: 'Parameter', Name: 'LipSync', Ids: ['PARAM_MOUTH_OPEN_Y'] }]
    })
  )
  writeFileSync(join(root, 'model.moc3'), Buffer.from('MOC3342\0fake', 'binary'))
  writeFileSync(join(root, 'textures', 'texture_00.png'), Buffer.from('89504e470d0a1a0a', 'hex'))
  writeFileSync(join(root, 'motions', 'idle.motion3.json'), '{"Version":3,"Meta":{}}')
}

function request(workDir: string): {
  psdBytes: Uint8Array
  rigState: Record<string, unknown>
  workDir: string
  signal: AbortSignal
} {
  return {
    psdBytes: new Uint8Array([0x38, 0x42, 0x50, 0x53]),
    rigState: { parameters: [] },
    workDir,
    signal: new AbortController().signal
  }
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('resolveFakeBinderConfig', () => {
  it('stays disabled without the explicit flag', () => {
    expect(resolveFakeBinderConfig({ AGENT2LIVE_GOLDEN_MODEL_DIR: '/tmp/model' })).toBeNull()
  })

  it('requires the golden model directory when enabled', () => {
    expect(() => resolveFakeBinderConfig({ AGENT2LIVE_FAKE_BINDER: '1' })).toThrow(
      'AGENT2LIVE_FAKE_BINDER=1 requires AGENT2LIVE_GOLDEN_MODEL_DIR'
    )
  })

  it('returns the configured directory when both values are present', () => {
    expect(
      resolveFakeBinderConfig({
        AGENT2LIVE_FAKE_BINDER: '1',
        AGENT2LIVE_GOLDEN_MODEL_DIR: '/tmp/golden'
      })
    ).toEqual({ goldenDir: '/tmp/golden' })
  })
})

describe('assertGoldenModelDir', () => {
  it('rejects a missing directory', async () => {
    await expect(assertGoldenModelDir(join(tempDir('fake-binder-'), 'missing'))).rejects.toThrow(
      'does not exist'
    )
  })

  it('rejects a directory without a model family', async () => {
    const dir = tempDir('fake-binder-empty-')
    await expect(assertGoldenModelDir(dir)).rejects.toThrow('exactly one .model3.json family')
  })

  it('rejects a directory with multiple model families', async () => {
    const dir = tempDir('fake-binder-multi-')
    writeFileSync(join(dir, 'a.model3.json'), '{}')
    writeFileSync(join(dir, 'b.model3.json'), '{}')
    writeFileSync(join(dir, 'model.moc3'), 'MOC3')
    await expect(assertGoldenModelDir(dir)).rejects.toThrow('exactly one .model3.json family')
  })

  it('rejects a symbolic link root', async () => {
    const target = tempDir('fake-binder-target-')
    writeGoldenFamily(target)
    const link = join(tempDir('fake-binder-link-'), 'golden')
    symlinkSync(target, link)
    await expect(assertGoldenModelDir(link)).rejects.toThrow('must not be a symbolic link')
  })
})

describe('createFakeBinder', () => {
  it('copies the golden family into the isolated export directory', async () => {
    const golden = tempDir('fake-binder-golden-')
    writeGoldenFamily(golden)
    const workDir = tempDir('fake-binder-work-')
    const binder = createFakeBinder({ goldenDir: golden, now: () => 1000 })
    const result = await binder.build(request(workDir))

    expect(result.binderVersion).toBe(FAKE_BINDER_VERSION)
    expect(result.providerVersion).toBe('fake-golden')
    expect(result.files.map((file) => file.relativePath)).toEqual([
      'model.moc3',
      'model.model3.json',
      'motions/idle.motion3.json',
      'textures/texture_00.png'
    ])
    expect(result.evidence.files.map((file) => file.relativePath)).toEqual(
      result.files.map((file) => file.relativePath)
    )
    expect(result.evidence.binderVersion).toBe(FAKE_BINDER_VERSION)
    expect(result.evidence.phases.map((phase) => phase.status)).toEqual(['ok', 'ok'])
    expect(result.evidence.partialFiles).toEqual([])
    expect(result.durationMs).toBe(0)
    expect(workDir).toBe(result.evidence.runDir)
  })

  it('copies only runtime model-family files from the golden directory', async () => {
    const golden = tempDir('fake-binder-golden-')
    writeGoldenFamily(golden)
    writeFileSync(join(golden, 'notes.txt'), 'notes')
    writeFileSync(join(golden, 'textures', '.DS_Store'), 'metadata')
    const workDir = tempDir('fake-binder-work-')
    const binder = createFakeBinder({ goldenDir: golden, now: () => 1000 })
    const result = await binder.build(request(workDir))

    expect(result.files.map((file) => file.relativePath)).toEqual([
      'model.moc3',
      'model.model3.json',
      'motions/idle.motion3.json',
      'textures/texture_00.png'
    ])
  })

  it('rejects symbolic links inside the golden family', async () => {
    const golden = tempDir('fake-binder-golden-')
    writeGoldenFamily(golden)
    const outside = join(tempDir('fake-binder-outside-'), 'secret.txt')
    writeFileSync(outside, 'secret')
    symlinkSync(outside, join(golden, 'escape.txt'))
    const workDir = tempDir('fake-binder-work-')
    const binder = createFakeBinder({ goldenDir: golden, now: () => 1000 })

    await expect(binder.build(request(workDir))).rejects.toMatchObject({
      name: 'BinderBuildError',
      code: 'LIVE2D_BINDER_FAILED'
    })
    const error = await binder.build(request(workDir)).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(BinderBuildError)
    expect((error as BinderBuildError).evidence.phases.at(-1)?.status).toBe('failed')
  })

  it('rejects an empty PSD before touching the golden family', async () => {
    const golden = tempDir('fake-binder-golden-')
    writeGoldenFamily(golden)
    const workDir = tempDir('fake-binder-work-')
    const binder = createFakeBinder({ goldenDir: golden, now: () => 1000 })
    const input = { ...request(workDir), psdBytes: new Uint8Array() }

    await expect(binder.build(input)).rejects.toMatchObject({
      name: 'BinderBuildError',
      code: 'LIVE2D_BINDER_FAILED'
    })
  })
})
