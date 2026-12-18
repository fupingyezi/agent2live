import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { BinderBuildError } from '../binder'
import { buildWithPsd2LiveCli, resolvePsd2LiveCliRuntime, type Psd2LiveCliRuntime } from '../psd2live-cli'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'psd2live-cli-test-'))
  cleanups.push(async () => rm(dir, { recursive: true, force: true }))
  return dir
}

async function fakeWorkerRuntime(): Promise<{ runtime: Psd2LiveCliRuntime; root: string }> {
  const root = await tempDir()
  const script = `const fs = require('node:fs')
const path = require('node:path')
const args = process.argv.slice(2)
const input = args[args.indexOf('--input') + 1]
const output = args[args.indexOf('--output') + 1]
const bytes = fs.readFileSync(input)
if (bytes.toString() === 'FAIL') {
  process.stderr.write('fake export failed\\n')
  process.exit(2)
}
fs.mkdirSync(path.join(output, 'input.4096'), { recursive: true })
fs.writeFileSync(path.join(output, 'input.model3.json'), '{"Version":3}')
fs.writeFileSync(path.join(output, 'input.moc3'), Buffer.from([1, 2, 3]))
fs.writeFileSync(path.join(output, 'input.4096', 'texture_00.png'), Buffer.from([4, 5]))
`
  const scriptPath = join(root, 'worker.cjs')
  await writeFile(scriptPath, script)
  return {
    root,
    runtime: {
      directory: root,
      command: process.execPath,
      jvmArgs: [scriptPath],
      classpath: [],
      mainClass: 'unused',
      version: '3.4.0'
    }
  }
}

describe('resolvePsd2LiveCliRuntime', () => {
  it('resolves a staged packaged runtime manifest with relative paths', async () => {
    const root = await tempDir()
    const java = join(root, 'jre', 'bin', 'java')
    await mkdir(join(root, 'jre', 'bin'), { recursive: true })
    await writeFile(java, '#!/bin/sh\n')
    await mkdir(join(root, 'lib'), { recursive: true })
    await writeFile(join(root, 'lib', '000-app.jar'), 'jar')
    await mkdir(join(root, 'resources'), { recursive: true })
    await writeFile(join(root, 'resources', 'LICENSE'), 'license')
    await writeFile(
      join(root, 'psd2live-cli.json'),
      JSON.stringify({
        schemaVersion: 'psd2live-cli/1',
        version: '3.4.0',
        java: 'jre/bin/java',
        mainClass: 'io.github.psd2live.MainKt',
        classpath: ['lib/000-app.jar'],
        resourcesDir: 'resources'
      })
    )
    const runtime = await resolvePsd2LiveCliRuntime({ PSD2LIVE_DIR: root })
    expect(runtime).toMatchObject({
      directory: root,
      command: java,
      classpath: [join(root, 'lib', '000-app.jar')],
      mainClass: 'io.github.psd2live.MainKt',
      version: '3.4.0'
    })
    expect(runtime?.jvmArgs).toContain(`-Dcompose.application.resources.dir=${join(root, 'resources')}`)
  })

  it('reads dev build/run java and jvm.args from a local checkout', async () => {
    const root = await tempDir()
    await mkdir(join(root, 'build', 'run'), { recursive: true })
    await mkdir(join(root, 'build', 'libs'), { recursive: true })
    await writeFile(join(root, 'build', 'run', 'java'), process.execPath)
    await writeFile(join(root, 'jar-a.jar'), 'a')
    await writeFile(join(root, 'build', 'libs', 'psd2live-3.4.0.jar'), 'app')
    await writeFile(
      join(root, 'build', 'run', 'jvm.args'),
      [
        '"-Dfile.encoding=UTF-8"',
        '"-cp"',
        `"${join(root, 'jar-a.jar')}"`,
        '"io.github.psd2live.MainKt"'
      ].join('\n')
    )
    const runtime = await resolvePsd2LiveCliRuntime({ PSD2LIVE_DIR: root })
    expect(runtime).toMatchObject({
      command: process.execPath,
      jvmArgs: ['-Dfile.encoding=UTF-8'],
      classpath: [join(root, 'jar-a.jar')],
      mainClass: 'io.github.psd2live.MainKt',
      version: '3.4.0'
    })
  })

  it('returns null without a configured directory', async () => {
    await expect(resolvePsd2LiveCliRuntime({})).resolves.toBeNull()
  })
})

describe('buildWithPsd2LiveCli', () => {
  it('runs the CLI against an isolated build directory and collects model files', async () => {
    const { runtime, root } = await fakeWorkerRuntime()
    const workDir = join(root, 'build')
    let now = 1_000
    const result = await buildWithPsd2LiveCli(
      runtime,
      {
        psdBytes: Buffer.from('8BPS'),
        rigState: { parts: [] },
        workDir,
        signal: new AbortController().signal
      },
      { now: () => (now += 10) }
    )
    expect(result.files.map((file) => file.relativePath)).toEqual([
      'input.4096/texture_00.png',
      'input.moc3',
      'input.model3.json'
    ])
    expect(result.binderVersion).toBe('psd2live@3.4.0')
    expect(result.evidence).toMatchObject({
      target: 'moc3',
      serverName: 'psd2live-cli',
      psdPath: join(workDir, 'input.psd'),
      exportDir: join(workDir, 'export')
    })
    expect(result.evidence.phases.map((phase) => `${phase.step}:${phase.status}`)).toEqual([
      'worker:ok',
      'export:ok',
      'collect:ok'
    ])
    expect(await readFile(join(workDir, 'input.psd'), 'utf8')).toBe('8BPS')
  })

  it('reports CLI export failures with evidence', async () => {
    const { runtime, root } = await fakeWorkerRuntime()
    const workDir = join(root, 'build')
    const error = await buildWithPsd2LiveCli(runtime, {
      psdBytes: Buffer.from('FAIL'),
      rigState: {},
      workDir,
      signal: new AbortController().signal
    }).catch((reason: unknown) => reason)
    expect(error).toBeInstanceOf(BinderBuildError)
    expect(error).toMatchObject({
      code: 'LIVE2D_BINDER_FAILED',
      details: { step: 'export', reason: 'fake export failed' }
    })
    const evidence = (error as BinderBuildError).evidence
    expect(evidence.phases).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ step: 'worker', status: 'ok' }),
        expect.objectContaining({ step: 'export', status: 'failed', code: 'LIVE2D_BINDER_FAILED' })
      ])
    )
  })
})
